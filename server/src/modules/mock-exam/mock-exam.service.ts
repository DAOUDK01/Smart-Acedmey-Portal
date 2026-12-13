import { BadRequestException, Injectable } from "@nestjs/common";
import { PrismaService } from "../../prisma.service";
import { refreshStudentProgress } from "../content/student-progress";
import { QuizStatus, MockExamStatus } from "@prisma/client";
import { AuthenticatedUser, studentKeyFor } from "../auth/identity";
import {
  CreateMockExamDto,
  UpdateMockExamDto,
  AddMockExamQuestionsDto,
  SubmitMockExamDto,
} from "./mock-exam.dto";
import { serializeMockExam, serializeMockExams } from "./mock-exam.serializer";

@Injectable()
export class MockExamService {
  constructor(private readonly prisma: PrismaService) {}

  private readonly questionInclude = {
    questions: {
      orderBy: { sortOrder: "asc" as const },
      include: { question: true },
    },
  };

  private async findExamOrThrow(id: string) {
    const exam = await this.prisma.mockExam.findUnique({
      where: { id },
      include: this.questionInclude,
    });
    if (!exam) {
      throw new BadRequestException("Mock exam not found");
    }
    return exam;
  }

  listTeacherMockExams() {
    return this.prisma.mockExam
      .findMany({
        include: this.questionInclude,
        orderBy: { createdAt: "desc" },
      })
      .then(serializeMockExams);
  }

  async createMockExam(dto: CreateMockExamDto) {
    const questionIds = dto.questionIds ?? [];
    const questions = questionIds.length
      ? await this.prisma.quizQuestion.findMany({
          where: { id: { in: questionIds } },
          select: { id: true },
        })
      : [];
    const foundIds = new Set(questions.map((question) => question.id));
    const missing = questionIds.filter((id) => !foundIds.has(id));
    if (missing.length > 0) {
      throw new BadRequestException(
        `Some questions were not found: ${missing.join(", ")}`,
      );
    }

    const exam = await this.prisma.mockExam.create({
      data: {
        title: dto.title,
        description: dto.description ?? null,
        courseId: dto.courseId ?? null,
        durationSeconds: dto.durationSeconds ?? null,
        startsAt: dto.startsAt ? new Date(dto.startsAt) : null,
        endsAt: dto.endsAt ? new Date(dto.endsAt) : null,
        questions: {
          create: questionIds.map((questionId, index) => ({
            questionId,
            sortOrder: index + 1,
          })),
        },
      },
      include: this.questionInclude,
    });
    return serializeMockExam(exam);
  }

  async updateMockExam(id: string, dto: UpdateMockExamDto) {
    await this.findExamOrThrow(id);

    const data: Record<string, unknown> = {
      title: dto.title,
      description: dto.description ?? undefined,
      courseId: dto.courseId ?? undefined,
      durationSeconds: dto.durationSeconds ?? undefined,
      startsAt:
        dto.startsAt !== undefined
          ? dto.startsAt
            ? new Date(dto.startsAt)
            : null
          : undefined,
      endsAt:
        dto.endsAt !== undefined
          ? dto.endsAt
            ? new Date(dto.endsAt)
            : null
          : undefined,
    };

    if (dto.questionIds) {
      const questions = dto.questionIds.length
        ? await this.prisma.quizQuestion.findMany({
            where: { id: { in: dto.questionIds } },
            select: { id: true },
          })
        : [];
      const foundIds = new Set(questions.map((question) => question.id));
      const missing = dto.questionIds.filter((id) => !foundIds.has(id));
      if (missing.length > 0) {
        throw new BadRequestException(
          `Some questions were not found: ${missing.join(", ")}`,
        );
      }
      data.questions = {
        deleteMany: {},
        create: dto.questionIds.map((questionId, index) => ({
          questionId,
          sortOrder: index + 1,
        })),
      };
    }

    const exam = await this.prisma.mockExam.update({
      where: { id },
      data,
      include: this.questionInclude,
    });
    return serializeMockExam(exam);
  }

  async addQuestions(id: string, dto: AddMockExamQuestionsDto) {
    await this.findExamOrThrow(id);

    const questions = dto.questionIds.length
      ? await this.prisma.quizQuestion.findMany({
          where: { id: { in: dto.questionIds } },
          select: { id: true },
        })
      : [];
    const foundIds = new Set(questions.map((question) => question.id));
    const missing = dto.questionIds.filter((questionId) => !foundIds.has(questionId));
    if (missing.length > 0) {
      throw new BadRequestException(
        `Some questions were not found: ${missing.join(", ")}`,
      );
    }

    const existing = await this.prisma.mockExamQuestion.findMany({
      where: { examId: id, questionId: { in: dto.questionIds } },
      select: { questionId: true },
    });
    const existingIds = new Set(existing.map((entry) => entry.questionId));
    const nextSortOrder = await this.prisma.mockExamQuestion.count({
      where: { examId: id },
    });

    await this.prisma.mockExamQuestion.createMany({
      data: dto.questionIds
        .filter((questionId) => !existingIds.has(questionId))
        .map((questionId, index) => ({
          examId: id,
          questionId,
          sortOrder: nextSortOrder + index + 1,
        })),
    });

    return serializeMockExam(await this.findExamOrThrow(id));
  }

  async removeQuestion(id: string, questionId: string) {
    await this.prisma.mockExamQuestion.deleteMany({
      where: { examId: id, questionId },
    });
    return serializeMockExam(await this.findExamOrThrow(id));
  }

  async publishMockExam(id: string) {
    const exam = await this.prisma.mockExam.findUnique({
      where: { id },
      include: {
        questions: { select: { question: { select: { id: true, status: true } } } },
      },
    });
    if (!exam) {
      throw new BadRequestException("Mock exam not found");
    }
    if (exam.status === MockExamStatus.ARCHIVED) {
      throw new BadRequestException("Archived mock exams cannot be published");
    }
    if (exam.questions.length === 0) {
      throw new BadRequestException(
        "Add at least one question to the exam before publishing.",
      );
    }
    const rejected = exam.questions.filter(
      (entry) => entry.question.status === QuizStatus.REJECTED,
    );
    if (rejected.length > 0) {
      throw new BadRequestException(
        `${rejected.length} question${rejected.length > 1 ? "s were" : " was"} rejected. Remove ${rejected.length > 1 ? "them" : "it"} from the exam before publishing.`,
      );
    }

    // Publishing is the teacher's sign-off on the questions they put in the exam, so pending
    // questions are approved here (the same transition as the teacher's Approve action) instead of
    // leaving the exam stuck as a draft that students never see.
    const pendingIds = exam.questions
      .filter(
        (entry) =>
          entry.question.status === QuizStatus.PENDING ||
          entry.question.status === QuizStatus.EDITED,
      )
      .map((entry) => entry.question.id);
    const now = new Date();

    const [, updated] = await this.prisma.$transaction([
      this.prisma.quizQuestion.updateMany({
        where: { id: { in: pendingIds } },
        data: {
          status: QuizStatus.APPROVED,
          reviewedBy: "Teacher",
          reviewedAt: now,
          publishedAt: now,
        },
      }),
      this.prisma.mockExam.update({
        where: { id },
        data: { status: MockExamStatus.PUBLISHED, publishedAt: now },
        include: this.questionInclude,
      }),
    ]);
    return serializeMockExam(updated);
  }

  deleteMockExam(id: string) {
    return this.prisma.mockExam.delete({ where: { id } });
  }

  async listStudentMockExams(user?: AuthenticatedUser) {
    const studentId = await studentKeyFor(this.prisma, user);
    const now = new Date();
    const exams = await this.prisma.mockExam.findMany({
      where: {
        status: MockExamStatus.PUBLISHED,
        OR: [{ startsAt: null }, { startsAt: { lte: now } }],
        AND: [
          { OR: [{ endsAt: null }, { endsAt: { gte: now } }] },
          ...(studentId ? [{ attempts: { none: { studentId } } }] : []),
        ],
        questions: {
          some: { question: { status: QuizStatus.APPROVED } },
        },
      },
      include: this.questionInclude,
      orderBy: { createdAt: "desc" },
    });

    const examsWithApprovedOnly = exams
      .map((exam) => ({
        ...exam,
        questions: exam.questions.filter(
          (entry) => entry.question.status === QuizStatus.APPROVED,
        ),
      }))
      .filter((exam) => exam.questions.length > 0);

    return serializeMockExams(examsWithApprovedOnly);
  }

  async submitMockExam(id: string, body: SubmitMockExamDto, user?: AuthenticatedUser) {
    const studentId = await studentKeyFor(this.prisma, user);
    const exam = await this.prisma.mockExam.findUnique({
      where: { id },
      include: { questions: { include: { question: { select: { status: true, correctAnswer: true } } } } },
    });
    if (!exam) {
      throw new BadRequestException("Mock exam not found");
    }
    if (exam.status !== MockExamStatus.PUBLISHED) {
      throw new BadRequestException("This mock exam is not available");
    }
    const now = new Date();
    if (exam.startsAt && exam.startsAt > now) {
      throw new BadRequestException("This mock exam has not started yet");
    }
    if (exam.endsAt && exam.endsAt < now) {
      throw new BadRequestException("This mock exam has expired");
    }
    const existing = await this.prisma.mockExamAttempt.findFirst({
      where: { examId: id, studentId },
    });
    if (existing) {
      throw new BadRequestException("You have already submitted this mock exam");
    }

    const graded = exam.questions.filter(
      (entry) => entry.question.status === QuizStatus.APPROVED,
    );
    const totalQuestions = graded.length;
    const score = graded.filter(
      (entry) => body.answers[entry.questionId] === entry.question.correctAnswer,
    ).length;
    const passed = totalQuestions > 0 && score / totalQuestions >= 0.6;
    const attempt = await this.prisma.mockExamAttempt.create({
      data: {
        examId: id,
        studentId,
        score,
        totalQuestions,
        passed,
      },
    });
    // A mock exam is study activity too, so it keeps the streak going.
    await refreshStudentProgress(this.prisma, studentId).catch((error) =>
      console.warn("Could not refresh student progress", error),
    );
    return attempt;
  }
}
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { AclAction, DocumentStatus, NotificationLevel, Prisma, RetentionAction } from "@prisma/client";
import { AccessService, departmentMatch, type Actor } from "../../common/access/access.service";
import type { Principal } from "../../common/auth/principal";
import { advisoryLock, documentHoldLock } from "../../common/db/advisory-lock";
import { PrismaService } from "../../common/prisma/prisma.service";
import { removeCurrentObjects } from "../../common/storage/remove-current-objects";
import { StorageService } from "../../common/storage/storage.service";
import { AuditService } from "../audit/audit.service";
import { NotificationsService } from "../notifications/notifications.service";
import { CreateRetentionPolicyDto } from "./dto/create-retention-policy.dto";
import { ExecuteRetentionDto } from "./dto/execute-retention.dto";
import { ListRetentionQuery } from "./dto/list-retention.query";
import { ScheduleRetentionDto } from "./dto/schedule-retention.dto";
import { UpdateRetentionItemDto } from "./dto/update-retention-item.dto";
import { UpdateRetentionPolicyDto } from "./dto/update-retention-policy.dto";

const ITEM_INCLUDE = {
  document: {
    select: {
      id: true,
      docNo: true,
      title: true,
      status: true,
      isRecord: true,
      departmentId: true,
      retentionEnd: true,
      folderId: true,
      ownerId: true,
      owner: { select: { name: true } },
    },
  },
  policy: { select: { id: true, name: true, action: true, retentionMonths: true, legalBasis: true } },
} satisfies Prisma.RetentionItemInclude;

const ACTION_TO_STATUS: Record<RetentionAction, DocumentStatus> = {
  REVIEW: DocumentStatus.IN_REVIEW,
  ARCHIVE: DocumentStatus.ARCHIVED,
  DESTROY: DocumentStatus.DISPOSED,
};

export type DestroyedFileRecord = {
  version: number;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  checksumSha256: string;
  uploadedBy: string | null;
  uploadedAt: string;
};

export interface DestructionCertificate {
  storageCleanup: "pending" | "accepted" | "failed" | "unverified" | "not_required";
  certificateRef: string;
  auditEventId: string;
  auditHash: string | null;
  destroyedAt: string;
  performedById: string | null;
  performedBy: string | null;
  retentionItemId: string;
  document: { id: string; docNo: string; title: string };
  policy: { id: string; name: string; retentionMonths: number; legalBasis: string | null };
  dueAt: string | null;
  note: string | null;
  files: DestroyedFileRecord[];
  fileCount: number;
  totalBytes: number;
  storageErrors: number;
}

interface DestructionPlan {
  files: DestroyedFileRecord[];
  orphanFileIds: string[];
  storageKeys: string[];
  totalBytes: number;
}

@Injectable()
export class RetentionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly storage: StorageService,
  ) {}

  async listPolicies(principal: Principal) {
    const actor = await this.access.resolveActor(principal);
    const where: Prisma.RetentionPolicyWhereInput = this.access.isGlobal(actor)
      ? {}
      : { OR: [{ departmentId: departmentMatch(actor.departmentId) }, { departmentId: null }] };

    const items = await this.prisma.retentionPolicy.findMany({
      where,
      orderBy: { createdAt: "asc" },
      include: { _count: { select: { items: true } }, department: { select: { id: true, name: true } } },
    });
    return { items, meta: { total: items.length } };
  }

  async createPolicy(principal: Principal, dto: CreateRetentionPolicyDto) {
    const actor = await this.access.resolveActor(principal);
    const departmentId = this.access.isGlobal(actor) ? (dto.departmentId ?? null) : actor.departmentId;
    if (!this.access.isGlobal(actor) && !departmentId) throw new BadRequestException("Actor has no department");

    const policy = await this.prisma.retentionPolicy.create({
      data: {
        name: dto.name,
        description: dto.description,
        category: dto.category,
        legalBasis: dto.legalBasis,
        retentionMonths: dto.retentionMonths,
        action: dto.action,
        isActive: dto.isActive ?? true,
        departmentId,
      },
    });

    await this.audit.record({
      action: "retention.policy.create",
      entityType: "RetentionPolicy",
      entityId: policy.id,
      actorId: actor.id || null,
      departmentId,
      detail: { name: policy.name, retentionMonths: policy.retentionMonths, action: policy.action },
    });

    return policy;
  }

  async updatePolicy(principal: Principal, id: string, dto: UpdateRetentionPolicyDto) {
    const actor = await this.access.resolveActor(principal);
    const policy = await this.prisma.retentionPolicy.findUnique({ where: { id } });
    if (!policy) throw new NotFoundException("Retention policy not found");
    this.assertPolicyScope(actor, policy.departmentId);
    if (dto.departmentId !== undefined) this.assertPolicyScope(actor, dto.departmentId);

    const updated = await this.prisma.retentionPolicy.update({
      where: { id },
      data: {
        name: dto.name,
        description: dto.description,
        category: dto.category,
        legalBasis: dto.legalBasis,
        retentionMonths: dto.retentionMonths,
        action: dto.action,
        departmentId: dto.departmentId,
        isActive: dto.isActive,
      },
    });

    await this.audit.record({
      action: "retention.policy.update",
      entityType: "RetentionPolicy",
      entityId: id,
      actorId: actor.id || null,
      departmentId: updated.departmentId,
      detail: { ...dto },
    });

    return updated;
  }

  async deletePolicy(principal: Principal, id: string) {
    const actor = await this.access.resolveActor(principal);
    const policy = await this.prisma.retentionPolicy.findUnique({
      where: { id },
      include: { _count: { select: { items: true } } },
    });
    if (!policy) throw new NotFoundException("Retention policy not found");
    this.assertPolicyScope(actor, policy.departmentId);
    if (policy._count.items > 0) throw new ConflictException("Retention policy is in use");

    await this.prisma.retentionPolicy.delete({ where: { id } });

    await this.audit.record({
      action: "retention.policy.delete",
      entityType: "RetentionPolicy",
      entityId: id,
      actorId: actor.id || null,
      departmentId: policy.departmentId,
      detail: { name: policy.name },
    });

    return { id, deleted: true };
  }

  async listItems(principal: Principal, query: ListRetentionQuery) {
    const actor = await this.access.resolveActor(principal);
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 25;

    const where: Prisma.RetentionItemWhereInput = {};
    if (query.status) where.status = query.status;
    if (query.policyId) where.policyId = query.policyId;
    if (query.action) where.action = query.action;
    const now = Date.now();
    const week = new Date(now + 7 * 86_400_000);
    if (query.dueOnly || query.urgency === "due") where.dueAt = { lte: new Date(now) };
    else if (query.urgency === "week") where.dueAt = { gt: new Date(now), lte: week };
    else if (query.urgency === "month") where.dueAt = { gt: week, lte: new Date(now + 30 * 86_400_000) };

    if (this.access.isGlobal(actor)) {
      if (query.departmentId) where.document = { departmentId: query.departmentId };
    } else {
      const visibility = await this.access.documentVisibilityFilter(actor);
      if (visibility) where.document = visibility;
    }
    if (query.hold) {
      const activeHold = { hold: { status: "ACTIVE" as const } };
      const holds = query.hold === "held" ? { some: activeHold } : { none: activeHold };
      where.AND = [{ document: { holds } }];
    }
    const search = query.q?.trim();
    if (search) {
      const match = { contains: search, mode: "insensitive" as const };
      where.OR = [
        { document: { title: match } },
        { document: { docNo: match } },
        { document: { owner: { name: match } } },
        { policy: { name: match } },
      ];
    }

    const [items, total] = await this.prisma.$transaction([
      this.prisma.retentionItem.findMany({
        where,
        orderBy: query.status === "executed" ? [{ executedAt: "desc" }, { id: "asc" }] : [{ dueAt: "asc" }, { id: "asc" }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: ITEM_INCLUDE,
      }),
      this.prisma.retentionItem.count({ where }),
    ]);

    return { items: await this.withHoldFlags(items), meta: { page, pageSize, total } };
  }

  async schedule(principal: Principal, dto: ScheduleRetentionDto) {
    const document = await this.prisma.document.findUnique({ where: { id: dto.documentId } });
    if (!document) throw new NotFoundException("Document not found");

    const actor = await this.access.assert(principal, AclAction.APPROVE, document.folderId);
    this.assertDepartment(actor, document.departmentId);

    const policy = await this.prisma.retentionPolicy.findUnique({ where: { id: dto.policyId } });
    if (!policy) throw new NotFoundException("Retention policy not found");
    if (!policy.isActive) throw new BadRequestException("Retention policy is inactive");
    if (policy.departmentId && document.departmentId && policy.departmentId !== document.departmentId) {
      throw new BadRequestException("Retention policy does not apply to this department");
    }

    const item = await this.prisma.$transaction(async (tx) => {
      await advisoryLock(tx, documentHoldLock(document.id));
      const current = await tx.document.findUnique({ where: { id: document.id } });
      if (!current) throw new NotFoundException("Document not found");
      if (current.status === DocumentStatus.DISPOSED) throw new ConflictException("Disposed documents cannot be scheduled for retention");
      const policyDueAt = this.addMonths(current.createdAt, policy.retentionMonths);
      const dueAt = current.retentionEnd && current.retentionEnd > policyDueAt ? current.retentionEnd : policyDueAt;
      const scheduled = await tx.retentionItem.upsert({
        where: { documentId_policyId: { documentId: document.id, policyId: policy.id } },
        update: { dueAt, action: policy.action, status: "scheduled", executedAt: null },
        create: { documentId: document.id, policyId: policy.id, dueAt, action: policy.action },
        include: ITEM_INCLUDE,
      });

      await tx.document.update({ where: { id: document.id }, data: { retentionEnd: dueAt } });

      await this.audit.record(
        {
          action: "retention.schedule",
          entityType: "Document",
          entityId: document.id,
          actorId: actor.id || null,
          departmentId: document.departmentId,
          detail: { policyId: policy.id, dueAt: dueAt.toISOString(), action: policy.action },
        },
        tx,
      );
      return scheduled;
    });

    if (document.ownerId) {
      await this.notifications.push({
        userId: document.ownerId,
        title: "جدولة احتفاظ",
        message: `تمت جدولة الوثيقة ${document.docNo} وفق سياسة «${policy.name}»`,
        level: NotificationLevel.INFO,
        entityType: "Document",
        entityId: document.id,
      });
    }

    return (await this.withHoldFlags([item]))[0];
  }

  async updateItem(principal: Principal, id: string, dto: UpdateRetentionItemDto) {
    const item = await this.prisma.retentionItem.findUnique({ where: { id }, include: ITEM_INCLUDE });
    if (!item) throw new NotFoundException("Retention item not found");

    const actor = await this.access.assert(principal, AclAction.APPROVE, item.document.folderId);
    this.assertDepartment(actor, item.document.departmentId);
    if (item.status === "executed") throw new ConflictException("Retention item already executed");

    const dueAt = new Date(dto.dueAt);
    if (Number.isNaN(dueAt.getTime())) throw new BadRequestException("Invalid due date");

    const updated = await this.prisma.$transaction(async (tx) => {
      await advisoryLock(tx, documentHoldLock(item.documentId));
      const current = await tx.retentionItem.findUnique({ where: { id } });
      if (!current || current.status === "executed") throw new ConflictException("Retention item is no longer scheduled");
      if (dueAt < current.dueAt) throw new BadRequestException("Retention deadline can only be extended");
      await tx.document.updateMany({
        where: { id: item.documentId, OR: [{ retentionEnd: null }, { retentionEnd: { lt: dueAt } }] },
        data: { retentionEnd: dueAt },
      });
      const changed = await tx.retentionItem.update({ where: { id }, data: { dueAt }, include: ITEM_INCLUDE });
      await this.audit.record(
        {
          action: "retention.extend",
          entityType: "Document",
          entityId: item.documentId,
          actorId: actor.id || null,
          departmentId: item.document.departmentId,
          detail: { retentionItemId: id, previousDueAt: current.dueAt, dueAt },
        },
        tx,
      );
      return changed;
    });

    return (await this.withHoldFlags([updated]))[0];
  }

  async execute(principal: Principal, id: string, dto: ExecuteRetentionDto) {
    const item = await this.prisma.retentionItem.findUnique({ where: { id }, include: ITEM_INCLUDE });
    if (!item) throw new NotFoundException("Retention item not found");

    const actor = await this.access.assert(principal, AclAction.APPROVE, item.document.folderId);
    this.assertDepartment(actor, item.document.departmentId);

    if (item.status === "executed") throw new ConflictException("Retention item already executed");

    const executedAt = new Date();

    const { document, event, plan, action, destroying } = await this.prisma.$transaction(async (tx) => {
      await advisoryLock(tx, documentHoldLock(item.documentId));
      const current = await tx.retentionItem.findUnique({ where: { id }, include: ITEM_INCLUDE });
      if (!current || current.status === "executed") throw new ConflictException("Retention item is no longer scheduled");
      if (current.document.status === DocumentStatus.DISPOSED) throw new ConflictException("Document has already been disposed");
      const pendingApprovals = await tx.approvalInstance.count({ where: { documentId: current.documentId, status: "PENDING" } });
      if (pendingApprovals > 0) throw new ConflictException("Document has a pending approval");
      const action = dto.action ?? current.action;
      const destroying = action === RetentionAction.DESTROY;

      if (destroying) {
        const activeHolds = await tx.legalHoldDocument.count({
          where: { documentId: item.documentId, hold: { status: "ACTIVE" } },
        });
        if (activeHolds > 0) throw new ConflictException("Document is under legal hold");
        const outstanding = await tx.retentionItem.count({ where: { documentId: current.documentId, dueAt: { gt: executedAt } } });
        if (
          outstanding > 0 ||
          current.dueAt > executedAt ||
          (current.document.retentionEnd && current.document.retentionEnd > executedAt)
        ) {
          throw new ConflictException("Retention period has not ended");
        }
      }

      const claimed = await tx.retentionItem.updateMany({
        where: { id, status: { not: "executed" } },
        data: { status: "executed", executedAt, action },
      });
      if (claimed.count === 0) throw new ConflictException("Retention item already executed");

      const destructionPlan = destroying ? await this.buildDestructionPlan(item.documentId, tx) : null;
      if (destructionPlan) {
        await tx.documentVersion.deleteMany({ where: { documentId: item.documentId } });
        await tx.fileObject.deleteMany({ where: { id: { in: destructionPlan.orphanFileIds } } });
      }

      const updatedDocument = await tx.document.update({
        where: { id: item.documentId },
        data: { status: ACTION_TO_STATUS[action], ...(destructionPlan ? { sizeBytes: 0n } : {}) },
        select: { id: true, docNo: true, title: true, status: true, retentionEnd: true },
      });

      const auditEvent = await this.audit.record(
        {
          action: destroying ? "retention.destroy" : "retention.execute",
          entityType: "Document",
          entityId: item.documentId,
          actorId: actor.id || null,
          actorName: principal.name ?? principal.username ?? null,
          departmentId: item.document.departmentId,
          result: "success",
          detail: {
            retentionItemId: id,
            action,
            policyId: item.policyId,
            note: dto.note ?? null,
            ...(destructionPlan ? { destruction: this.destructionAuditDetail(current, destructionPlan) } : {}),
          },
        },
        tx,
      );

      return { document: updatedDocument, event: auditEvent, plan: destructionPlan, action, destroying };
    });

    const failedKeys = plan ? await removeCurrentObjects(this.storage, plan.storageKeys) : [];
    if (plan?.storageKeys.length) {
      await this.audit.record({
        action: "retention.destroy.storage",
        entityType: "Document",
        entityId: item.documentId,
        actorId: actor.id || null,
        actorName: principal.name ?? principal.username ?? null,
        departmentId: item.document.departmentId,
        result: failedKeys.length ? "failure" : "success",
        detail: { retentionItemId: id, storageErrors: failedKeys.length, storageKeys: failedKeys },
      });
    }

    const updated = await this.prisma.retentionItem.findUnique({ where: { id }, include: ITEM_INCLUDE });
    const certificate = plan ? this.certificateFromEvent(event, updated ?? item) : null;
    if (certificate && plan?.storageKeys.length) {
      certificate.storageErrors = failedKeys.length;
      certificate.storageCleanup = failedKeys.length ? "failed" : "accepted";
    }

    if (item.document.ownerId) {
      await this.notifications.push({
        userId: item.document.ownerId,
        title: destroying ? "تنفيذ إتلاف" : "تنفيذ احتفاظ",
        message: `نُفّذ إجراء ${action} على الوثيقة ${item.document.docNo}`,
        level: destroying ? NotificationLevel.WARNING : NotificationLevel.SUCCESS,
        entityType: "Document",
        entityId: item.documentId,
      });
    }

    return { item: (await this.withHoldFlags([updated ?? item]))[0], document, certificate };
  }

  async certificate(principal: Principal, id: string): Promise<DestructionCertificate> {
    const item = await this.prisma.retentionItem.findUnique({ where: { id }, include: ITEM_INCLUDE });
    if (!item) throw new NotFoundException("Retention item not found");

    const actor = await this.access.assert(principal, AclAction.VIEW, item.document.folderId);
    this.assertDepartment(actor, item.document.departmentId);

    const scope = {
      entityType: "Document",
      entityId: item.documentId,
      detail: { path: ["retentionItemId"], equals: item.id },
    };
    const event = await this.prisma.auditEvent.findFirst({
      where: { ...scope, action: "retention.destroy" },
      orderBy: { seq: "desc" },
    });
    if (!event) throw new NotFoundException("No destruction certificate for this retention item");

    const certificate = this.certificateFromEvent(event, item);
    if (!certificate) throw new NotFoundException("No destruction certificate for this retention item");

    const storageEvent = await this.prisma.auditEvent.findFirst({
      where: { ...scope, action: "retention.destroy.storage" },
      orderBy: { seq: "desc" },
    });
    const reported = (storageEvent?.detail as { storageErrors?: unknown } | null)?.storageErrors;
    if (typeof reported === "number") {
      certificate.storageErrors = reported;
      certificate.storageCleanup = reported > 0 ? "failed" : "accepted";
    }

    return certificate;
  }

  private async withHoldFlags<T extends { documentId: string }>(items: T[]): Promise<(T & { onHold: boolean })[]> {
    if (items.length === 0) return [];
    const holds = await this.prisma.legalHoldDocument.findMany({
      where: { documentId: { in: items.map((item) => item.documentId) }, hold: { status: "ACTIVE" } },
      select: { documentId: true },
    });
    const held = new Set(holds.map((hold) => hold.documentId));
    return items.map((item) => ({ ...item, onHold: held.has(item.documentId) }));
  }

  private async buildDestructionPlan(documentId: string, tx: Prisma.TransactionClient): Promise<DestructionPlan> {
    const versions = await tx.documentVersion.findMany({
      where: { documentId },
      orderBy: { version: "asc" },
      select: {
        version: true,
        createdAt: true,
        createdBy: { select: { name: true } },
        file: {
          select: { id: true, storageKey: true, originalName: true, mimeType: true, sizeBytes: true, checksumSha256: true },
        },
      },
    });

    const fileIds = versions.map((version) => version.file.id);
    const sharedFileIds =
      fileIds.length > 0
        ? await tx.documentVersion.findMany({
            where: { fileId: { in: fileIds }, documentId: { not: documentId } },
            select: { fileId: true },
          })
        : [];
    const stillReferenced = new Set(sharedFileIds.map((version) => version.fileId));
    const orphanFileIds = fileIds.filter((fileId) => !stillReferenced.has(fileId));

    return {
      files: versions.map((version) => ({
        version: version.version,
        originalName: version.file.originalName,
        mimeType: version.file.mimeType,
        sizeBytes: Number(version.file.sizeBytes),
        checksumSha256: version.file.checksumSha256,
        uploadedBy: version.createdBy?.name ?? null,
        uploadedAt: version.createdAt.toISOString(),
      })),
      orphanFileIds,
      storageKeys: versions.filter((version) => orphanFileIds.includes(version.file.id)).map((version) => version.file.storageKey),
      totalBytes: versions.reduce((sum, version) => sum + Number(version.file.sizeBytes), 0),
    };
  }

  private destructionAuditDetail(item: Prisma.RetentionItemGetPayload<{ include: typeof ITEM_INCLUDE }>, plan: DestructionPlan) {
    return {
      policyName: item.policy.name,
      retentionMonths: item.policy.retentionMonths,
      legalBasis: item.policy.legalBasis,
      dueAt: item.dueAt.toISOString(),
      files: plan.files,
      fileCount: plan.files.length,
      storageKeys: plan.storageKeys,
      totalBytes: plan.totalBytes,
      storageErrors: 0,
    };
  }

  private certificateFromEvent(
    event: { id: string; ts: Date; hash: string | null; actorId: string | null; actorName: string | null; detail: Prisma.JsonValue },
    item: Prisma.RetentionItemGetPayload<{ include: typeof ITEM_INCLUDE }>,
  ): DestructionCertificate | null {
    const detail = event.detail as
      { note?: string | null; destruction?: ReturnType<RetentionService["destructionAuditDetail"]> } | null | undefined;
    const destruction = detail?.destruction;
    if (!destruction) return null;

    return {
      storageCleanup: destruction.storageKeys ? (destruction.storageKeys.length ? "pending" : "not_required") : "unverified",
      certificateRef: `DES-${event.id.slice(0, 8).toUpperCase()}-${event.ts.getUTCFullYear()}`,
      auditEventId: event.id,
      auditHash: event.hash,
      destroyedAt: event.ts.toISOString(),
      performedById: event.actorId,
      performedBy: event.actorName,
      retentionItemId: item.id,
      document: { id: item.documentId, docNo: item.document.docNo, title: item.document.title },
      policy: {
        id: item.policy.id,
        name: destruction.policyName ?? item.policy.name,
        retentionMonths: destruction.retentionMonths ?? item.policy.retentionMonths,
        legalBasis: destruction.legalBasis ?? item.policy.legalBasis,
      },
      dueAt: destruction.dueAt ?? item.dueAt.toISOString(),
      note: detail?.note ?? null,
      files: destruction.files ?? [],
      fileCount: destruction.fileCount ?? destruction.files?.length ?? 0,
      totalBytes: destruction.totalBytes ?? 0,
      storageErrors: destruction.storageErrors ?? 0,
    };
  }

  private assertPolicyScope(actor: Actor, departmentId: string | null) {
    if (!this.access.isGlobal(actor) && departmentId !== actor.departmentId) {
      throw new ForbiddenException("Out of department scope");
    }
  }

  private assertDepartment(actor: Actor, departmentId: string | null) {
    if (!this.access.isGlobal(actor) && departmentId && departmentId !== actor.departmentId) {
      throw new ForbiddenException("Out of department scope");
    }
  }

  private addMonths(date: Date, months: number): Date {
    const result = new Date(date);
    result.setUTCMonth(result.getUTCMonth() + months);
    return result;
  }
}

import { z } from "zod";

export type TaskOperation =
  | "list"
  | "detail"
  | "assignees"
  | "dispatch"
  | "action"
  | "pending-count";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,36}$/u);
const datetime = z.number().int().min(0).max(4102444800000);
const username = z.string().trim().min(1).max(100);
const note = z.string().trim().max(2000);
const setupSchema = z.object({ userId: id, canCreate: z.boolean() });
const memberSchema = z.object({ id, name: z.string(), username });
const taskSchema = z.object({
  id,
  title: z.string(),
  instructions: z.string().nullish(),
  issuerId: z.string().nullish(),
  issuerType: z.string(),
  assigneeId: id,
  state: z.enum(["ACTIVE", "DONE", "CANCELED"]),
  handlingPhase: z.enum(["NORMAL", "REWORK", "REVIEW"]),
  currentStep: z.number().int().min(0),
  currentStepName: z.string().nullish(),
  currentStepStarted: z.boolean(),
  progress: z.number().int().min(0).max(100).nullish(),
  version: z.number().int().positive(),
  dueAt: datetime.nullish(),
  source: z.object({ type: z.string(), code: z.string(), name: z.string() }).nullish(),
});
const detailSchema = z.object({
  task: taskSchema,
  nodes: z.array(
    z.object({
      step: z.number().int().positive(),
      plannedId: id.nullish(),
      allowSelection: z.boolean(),
    }),
  ),
  rework: z.object({ reason: z.string(), reviewerId: id }).nullish(),
  events: z.array(
    z.object({
      actorId: z.string().nullish(),
      actorType: z.string(),
      kind: z.string(),
      note: z.string().nullish(),
      createdAt: datetime,
    }),
  ),
});
const rowsSchema = z.object({ items: z.array(taskSchema), total: z.number().int().min(0) });
const viewNames = {
  mine: "mine",
  sent: "issued",
  history: "handled",
  all: "board",
  review: "mine",
};
const lanes = { "": "", 待办理: "ready", 进行中: "doing", 已完成: "done" } as const;
const statusNames = {
  DONE: "已完成",
  CANCELED: "已取消",
} as const;
const eventNames = new Map([
  ["CREATED", "派发任务"],
  ["STARTED", "开始办理"],
  ["FEEDBACK", "保存进展"],
  ["STEP_DONE", "完成当前环节"],
  ["RETURNED", "退回重办"],
  ["RESUBMITTED", "重新提交"],
  ["DONE", "办结任务"],
  ["CANCELED", "取消任务"],
  ["ASSIGNED", "继续指派"],
  ["COMMENT", "留言"],
  ["FILE", "上传附件"],
]);
const actions = {
  start: "start",
  progress: "feedback",
  delegate: "assign",
  advance: "advance",
  submit: "advance",
  restore_review: "advance",
  accept: "advance",
  return: "return",
  complete: "complete",
  cancel: "cancel",
} as const;
const pageSize = 20;
const shanghai = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai",
  dateStyle: "short",
  timeStyle: "medium",
  hourCycle: "h23",
});

const listInput = z.strictObject({
  scope: z.enum(["mine", "sent", "history", "all", "review"]),
  page: z.number().int().min(1).max(10000),
  q: z.string().trim().max(160),
  status: z.enum(["", "待办理", "进行中", "已完成"]),
  overdue: z.enum(["", "1"]),
});
const dispatchInput = z
  .strictObject({
    title: z.string().trim().min(1).max(160),
    instruction: note.min(1),
    owner_username: username.optional(),
    issuer_review: z.literal(true).optional(),
    due_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
    request_key: z.string().max(128).optional(),
    nodes: z
      .array(z.strictObject({ name: z.string().trim().min(1).max(64), owner_username: username }))
      .min(2)
      .max(20)
      .optional(),
  })
  .refine(
    (value) =>
      Boolean(value.nodes) !== Boolean(value.owner_username) &&
      (!value.issuer_review || !value.nodes),
  );
const actionInput = z
  .strictObject({
    id,
    action: z.enum([
      "start",
      "progress",
      "delegate",
      "advance",
      "submit",
      "restore_review",
      "accept",
      "return",
      "complete",
      "cancel",
    ]),
    version: z.number().int().positive(),
    note,
    evidence: z.literal("").optional(),
    owner_username: username.optional(),
    assignee_id: id.optional(),
    progress: z.number().int().min(0).max(100).optional(),
  })
  .refine((value) => !value.assignee_id || !value.owner_username);
const envelope = z.object({ success: z.boolean(), code: z.number().int(), result: z.unknown() });

type Task = z.infer<typeof taskSchema>;
type Setup = z.infer<typeof setupSchema>;
type Transport = (route: string, options: RequestInit) => Promise<Response>;

function parseInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw Error("AGED_TASK_HTTP_400");
  return parsed.data;
}

function statusFor(task: Task) {
  if (task.state !== "ACTIVE") return statusNames[task.state];
  if (
    task.currentStep === 2 &&
    task.currentStepName === "派发人验收" &&
    task.assigneeId === task.issuerId &&
    task.handlingPhase !== "REWORK"
  )
    return "待验收";
  return task.currentStepStarted || (task.handlingPhase === "NORMAL" && task.currentStep > 1)
    ? "进行中"
    : "待办理";
}

function responseRow(task: Task, names: ReadonlyMap<string, string>, now: number) {
  return {
    id: task.id,
    task_name: task.title,
    status: statusFor(task),
    owner: names.get(task.assigneeId) ?? null,
    dispatcher: task.issuerId
      ? (names.get(task.issuerId) ?? task.source?.name ?? null)
      : (task.source?.name ?? null),
    due_date: task.dueAt == null ? null : shanghai.format(task.dueAt).slice(0, 10),
    overdue: task.state === "ACTIVE" && task.dueAt != null && task.dueAt < now,
  };
}

function taskActions(task: Task, setup: Setup, hasNext: boolean, issuerReview: boolean) {
  if (task.state !== "ACTIVE") return [];
  const available: Array<keyof typeof actions> = [];
  if (task.assigneeId === setup.userId) {
    if (!task.currentStepStarted) available.push("start");
    available.push("progress");
    if (task.currentStep === 0) available.push("complete", "delegate");
    else {
      if (task.handlingPhase === "REWORK") available.push("restore_review");
      else if (task.handlingPhase === "REVIEW" || !hasNext) available.push("accept");
      else available.push(issuerReview ? "submit" : "advance");
      if (task.currentStep > 1) available.push("return");
    }
  }
  if (
    setup.canCreate &&
    task.issuerType === "USER" &&
    task.issuerId === setup.userId &&
    task.source?.type === "GEA" &&
    task.source.code === "GEA"
  )
    available.push("cancel");
  return available;
}

export async function nativeTaskCenter(
  operation: `tasks/${TaskOperation}`,
  payload: unknown,
  transport: Transport,
  signal: AbortSignal,
  now = Date.now(),
) {
  async function call<T>(route: string, schema: z.ZodType<T>, body?: object): Promise<T> {
    signal.throwIfAborted();
    const response = await transport("/api/v1/task-center" + route, {
      method: body === undefined ? "GET" : "POST",
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    signal.throwIfAborted();
    const reply = envelope.safeParse(await response.json().catch(() => null));
    signal.throwIfAborted();
    if (!response.ok || (reply.success && !reply.data.success)) {
      const code = response.ok && reply.success ? reply.data.code : response.status;
      if (route === "/setup" && code === 404) throw Error("AGED_TASK_NOT_CONFIGURED");
      throw Error("AGED_TASK_HTTP_" + code);
    }
    if (!reply.success) throw Error("AGED_TASK_INVALID_RESPONSE");
    const result = schema.safeParse(reply.data.result);
    if (!result.success) throw Error("AGED_TASK_INVALID_RESPONSE");
    return result.data;
  }

  async function namesFor(values: readonly (string | null | undefined)[]) {
    const ids = [
      ...new Set(
        values.flatMap((value) => {
          const parsed = id.safeParse(value);
          return parsed.success ? [parsed.data] : [];
        }),
      ),
    ];
    const names = new Map<string, string>();
    for (let offset = 0; offset < ids.length; offset += 75) {
      const parameters = new URLSearchParams({ ids: ids.slice(offset, offset + 75).join(",") });
      for (const member of await call("/members?" + parameters, z.array(memberSchema))) {
        names.set(member.id, member.name);
      }
    }
    return names;
  }

  if (operation === "tasks/list" || operation === "tasks/pending-count") {
    const query = operation === "tasks/list" ? parseInput(listInput, payload) : null;
    if (!query) parseInput(z.strictObject({}), payload);
    const parameters = new URLSearchParams({
      view: query ? viewNames[query.scope] : "mine",
      page: String(query?.page ?? 1),
      size: String(query ? pageSize : 1),
    });
    if (query?.q) parameters.set("q", query.q);
    if (query?.overdue === "1") parameters.set("late", "true");
    const lane = query && lanes[query.status];
    if (lane) parameters.set("lane", lane);
    const setup = await call("/setup", setupSchema);
    const { items, total } = await call("/tasks?" + parameters, rowsSchema);
    if (!query) return { count: total };
    const names = await namesFor(
      items.flatMap((task) => [task.assigneeId, task.issuerType === "USER" ? task.issuerId : null]),
    );
    return {
      rows: items.map((task) => responseRow(task, names, now)),
      page: query.page,
      total_rows: total,
      total_pages: Math.max(1, Math.ceil(total / pageSize)),
      native: true,
      can_create: setup.canCreate,
    };
  }

  if (operation === "tasks/assignees") {
    const { q } = parseInput(z.strictObject({ q: z.string().trim().min(1).max(64) }), payload);
    const people = await call("/members?" + new URLSearchParams({ q }), z.array(memberSchema));
    return {
      people: people.map(({ id, name, username }) => ({
        member_id: id,
        username,
        realname: name,
        orgCodeTxt: "",
      })),
      hasMore: people.length === 50,
    };
  }

  if (operation === "tasks/dispatch") {
    const input = parseInput(dispatchInput, payload);
    const dueAt = Date.parse(input.due_date + "T23:59:59.999+08:00");
    if (Number.isNaN(dueAt) || shanghai.format(dueAt).slice(0, 10) !== input.due_date)
      throw Error("AGED_TASK_HTTP_400");
    let nodes = input.nodes;
    if (input.owner_username) {
      const setup = await call("/setup", setupSchema);
      if (!setup.canCreate) throw Error("AGED_TASK_HTTP_403");
      const members = await call(
        "/members?" + new URLSearchParams({ ids: setup.userId }),
        z.array(memberSchema),
      );
      const issuer = members.find((member) => member.id === setup.userId);
      if (!issuer) throw Error("AGED_TASK_HTTP_422");
      nodes = [
        { name: "负责人办理", owner_username: input.owner_username },
        { name: "派发人验收", owner_username: issuer.username },
      ];
    }
    return call("/tasks", z.object({ id }), {
      title: input.title,
      instructions: input.instruction,
      dueAt,
      nodes: nodes?.map(({ name, owner_username }) => ({
        name,
        assigneeUsername: owner_username,
        allowSelection: false,
      })),
    });
  }

  if (operation === "tasks/detail") {
    const input = parseInput(z.strictObject({ id }), payload);
    const [setup, detail] = await Promise.all([
      call("/setup", setupSchema),
      call("/tasks/" + input.id, detailSchema),
    ]);
    const { task, nodes, events, rework } = detail;
    const issuerReview =
      task.issuerType === "USER" &&
      !!task.issuerId &&
      nodes.length === 2 &&
      nodes.some(
        (node) => node.step === 2 && node.plannedId === task.issuerId && !node.allowSelection,
      );
    const next =
      task.handlingPhase === "REWORK"
        ? undefined
        : nodes.find(({ step }) => step === task.currentStep + 1);
    const names = await namesFor([
      task.assigneeId,
      task.issuerType === "USER" ? task.issuerId : null,
      rework?.reviewerId,
      ...events.filter((event) => event.actorType === "USER").map((event) => event.actorId),
    ]);
    return {
      ...responseRow(task, names, now),
      native: true,
      version: task.version,
      actions: taskActions(task, setup, Boolean(next), issuerReview),
      issuer_review: issuerReview,
      direct_task: task.currentStep === 0,
      current_node: task.currentStepName ?? undefined,
      has_next_reviewer: Boolean(next),
      next_assignee: next?.allowSelection ? (next.plannedId ? "optional" : "required") : undefined,
      reviewer: rework
        ? (names.get(rework.reviewerId) ?? null)
        : issuerReview && task.issuerId && task.state === "ACTIVE"
          ? (names.get(task.issuerId) ?? null)
          : null,
      rework_reason: rework?.reason,
      progress: task.progress ?? undefined,
      instruction: task.instructions ?? "",
      issue_id: null,
      timeline: events.map((event) => ({
        action:
          issuerReview && (event.kind === "STEP_DONE" || event.kind === "RESUBMITTED")
            ? "提交验收"
            : issuerReview && event.kind === "DONE"
              ? "验收通过"
              : (eventNames.get(event.kind) ?? "任务更新"),
        actor:
          (event.actorId && names.get(event.actorId)) ||
          (event.actorType === "USER" ? "用户" : "系统"),
        note: event.note ?? "",
        evidence: "",
        created_at: shanghai.format(event.createdAt),
      })),
    };
  }

  const input = parseInput(actionInput, payload);
  const route = "/tasks/" + input.id;
  if (input.action === "submit" && (!input.note || input.assignee_id || input.owner_username))
    throw Error("AGED_TASK_HTTP_400");
  if (input.action === "cancel")
    return call(route + "/cancel", z.object({ taskId: id }), { reason: input.note });
  const kind = actions[input.action];
  if ((input.owner_username || input.assignee_id) && kind !== "assign" && kind !== "advance")
    throw Error("AGED_TASK_HTTP_400");
  let assigneeId = input.assignee_id;
  if (input.owner_username) {
    const people = await call(
      "/members?" + new URLSearchParams({ q: input.owner_username.slice(0, 64) }),
      z.array(memberSchema),
    );
    assigneeId = people.find(({ username }) => username === input.owner_username)?.id;
    if (!assigneeId) throw Error("AGED_TASK_HTTP_422");
  }
  return call(route + "/actions", z.object({ id }), {
    kind,
    version: input.version,
    note: input.note,
    progress: input.progress,
    assigneeId,
  });
}

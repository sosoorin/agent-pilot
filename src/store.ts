import * as fs from "node:fs";
import * as path from "node:path";
import type { TaskRecord, TimelineEntry } from "./types.js";

/**
 * Persistent file-backed store for Pi Pilot tasks under `--data_dir`.
 * Writes `task.json` atomically so crashes never leave partial metadata.
 */
export class TaskStore {
  readonly dataDir: string;
  readonly tasksRoot: string;
  readonly worktreesRoot: string;

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    this.tasksRoot = path.join(this.dataDir, "tasks");
    this.worktreesRoot = path.join(this.dataDir, "worktrees");
    fs.mkdirSync(this.tasksRoot, { recursive: true });
    fs.mkdirSync(this.worktreesRoot, { recursive: true });
  }

  taskDir(taskId: string): string {
    if (!/^[a-zA-Z0-9._-]+$/.test(taskId)) {
      throw new Error(`Invalid taskId: ${taskId}`);
    }
    return path.join(this.tasksRoot, taskId);
  }

  private taskJsonPath(taskId: string): string {
    return path.join(this.taskDir(taskId), "task.json");
  }

  private eventsPath(taskId: string): string {
    return path.join(this.taskDir(taskId), "events.jsonl");
  }

  briefPath(taskId: string): string {
    return path.join(this.taskDir(taskId), "brief.md");
  }

  stderrPath(taskId: string): string {
    return path.join(this.taskDir(taskId), "stderr.log");
  }

  sessionsDir(taskId: string): string {
    return path.join(this.taskDir(taskId), "sessions");
  }

  createTask(task: TaskRecord, briefMarkdown: string): void {
    const dir = this.taskDir(task.taskId);
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(task.sessionDir, { recursive: true });
    fs.writeFileSync(this.briefPath(task.taskId), briefMarkdown, "utf8");
    this.writeTaskAtomic(task);
  }

  writeTaskAtomic(task: TaskRecord): void {
    const target = this.taskJsonPath(task.taskId);
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(task, null, 2), "utf8");
    fs.renameSync(tmp, target);
  }

  getTask(taskId: string): TaskRecord | null {
    const target = this.taskJsonPath(taskId);
    if (!fs.existsSync(target)) return null;
    try {
      return JSON.parse(fs.readFileSync(target, "utf8")) as TaskRecord;
    } catch {
      return null;
    }
  }

  updateTask(taskId: string, mutator: (task: TaskRecord) => void): TaskRecord {
    const current = this.getTask(taskId);
    if (!current) {
      throw new Error(`Task not found: ${taskId}`);
    }
    mutator(current);
    current.updatedAt = new Date().toISOString();
    this.writeTaskAtomic(current);
    return current;
  }

  listTasks(): TaskRecord[] {
    if (!fs.existsSync(this.tasksRoot)) return [];
    const entries = fs.readdirSync(this.tasksRoot, { withFileTypes: true });
    const tasks: TaskRecord[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const task = this.getTask(entry.name);
      if (task) tasks.push(task);
    }
    tasks.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return tasks;
  }

  appendEvent(taskId: string, entry: TimelineEntry): void {
    fs.appendFileSync(this.eventsPath(taskId), `${JSON.stringify(entry)}\n`, "utf8");
  }

  readEvents(taskId: string, limit = 100): TimelineEntry[] {
    const file = this.eventsPath(taskId);
    if (!fs.existsSync(file)) return [];
    const lines = fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter((l) => l.trim().length > 0);
    const slice = limit > 0 ? lines.slice(-limit) : lines;
    const out: TimelineEntry[] = [];
    for (const line of slice) {
      try {
        out.push(JSON.parse(line) as TimelineEntry);
      } catch {
        // Ignore malformed trailing lines if a write raced.
      }
    }
    return out;
  }

  readBrief(taskId: string): string {
    const file = this.briefPath(taskId);
    if (!fs.existsSync(file)) return "";
    return fs.readFileSync(file, "utf8");
  }

  readStderrTail(taskId: string, maxBytes = 8192): string {
    const file = this.stderrPath(taskId);
    if (!fs.existsSync(file)) return "";
    const stat = fs.statSync(file);
    if (stat.size === 0) return "";
    const start = Math.max(0, stat.size - maxBytes);
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      return buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  }

  findSessionFile(sessionDir: string, sessionId?: string): string | undefined {
    if (!fs.existsSync(sessionDir)) return undefined;
    const files = fs
      .readdirSync(sessionDir)
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => path.join(sessionDir, name));
    if (files.length === 0) return undefined;
    if (sessionId) {
      const matched = files.find((f) => path.basename(f).includes(sessionId));
      if (matched) return matched;
    }
    files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    return files[0];
  }

  /**
   * Reconciles any tasks left in `running` state from a prior server process.
   */
  reconcileOnBoot(): number {
    let fixed = 0;
    const now = new Date().toISOString();
    for (const task of this.listTasks()) {
      if (task.status === "running") {
        task.status = "stopped";
        task.updatedAt = now;
        task.lastError = "Interrupted by MCP server restart";
        const lastRun = task.runs[task.runs.length - 1];
        if (lastRun && lastRun.status === "running") {
          lastRun.status = "stopped";
          lastRun.endedAt = now;
          lastRun.failureReason = "Interrupted by MCP server restart";
        }
        this.writeTaskAtomic(task);
        this.appendEvent(task.taskId, {
          seq: Date.now(),
          timestamp: now,
          kind: "system",
          isError: true,
          message: "Interrupted by MCP server restart",
        });
        fixed += 1;
      }
    }
    return fixed;
  }
}

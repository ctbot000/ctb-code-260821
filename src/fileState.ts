import fs from "node:fs/promises";

/**
 * Tracks which files the agent has read and what their mtime was at that point.
 *
 * This backs the staleness invariant: an edit or an overwrite of an existing
 * file is rejected unless the agent read that file first and the file has not
 * changed since. It is the main reason `edit` is a dedicated tool rather than
 * something the model does through `bash` + `sed` - a bash command string gives
 * the harness nothing to enforce this against.
 */
export class FileState {
  private readonly reads = new Map<string, number>();

  /** Record that the agent has seen the current contents of `absPath`. */
  async recordRead(absPath: string): Promise<void> {
    try {
      const stat = await fs.stat(absPath);
      this.reads.set(absPath, stat.mtimeMs);
    } catch {
      // File vanished between read and stat; treat as unread.
      this.reads.delete(absPath);
    }
  }

  /** Forget a file, e.g. after the agent deletes it. */
  forget(absPath: string): void {
    this.reads.delete(absPath);
  }

  hasRead(absPath: string): boolean {
    return this.reads.has(absPath);
  }

  /**
   * Returns null when it is safe to modify `absPath`, or an error message
   * explaining what the agent must do first.
   */
  async checkFresh(absPath: string): Promise<string | null> {
    let stat;
    try {
      stat = await fs.stat(absPath);
    } catch {
      return null; // New file - nothing to be stale against.
    }

    const seenAt = this.reads.get(absPath);
    if (seenAt === undefined) {
      return `File has not been read in this session. Use the read tool on ${absPath} before modifying it.`;
    }
    if (stat.mtimeMs > seenAt) {
      return `File has been modified since it was last read (on disk: ${new Date(
        stat.mtimeMs,
      ).toISOString()}, last read: ${new Date(
        seenAt,
      ).toISOString()}). Read ${absPath} again before modifying it.`;
    }
    return null;
  }
}

/**
 * 共享池:看板、成员、邀请、活动记录,以及按看板打开的任务存储。
 *
 * ## 成员状态机
 * `invited`(被邀请、未接受)→ `active`(在席)→ `revoked`(已移除)。
 * 只有 `active` 能读写;`invited` 只能读邀请本身;`revoked` 等同于非成员。
 * 移除用 revoked 而不是 DELETE:活动记录要留"谁曾在这个看板里",且再邀请时
 * 可以复用同一行(状态回 active)。
 *
 * ## 邀请链接
 * token 是 22 字符 base36 随机串(约 114 bit),7 天过期、单次使用。
 * 判定顺序:存在 → 未过期 → 未被用 → 未归档;任一条不满足都回同一句人话。
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type {
  ActivityEntry,
  Board,
  BoardInvite,
  BoardMember,
  BoardRole,
  MemberState,
} from '../types.ts'
import { TaskStore } from './tasks.ts'

/** 邀请有效期(毫秒):7 天。 */
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** 活动记录默认条数。 */
export const ACTIVITY_LIMIT = 50

interface BoardRow {
  readonly id: string
  readonly name: string
  readonly owner_account: string
  readonly created_at: string
  readonly archived_at: string | null
}

interface MemberRow {
  readonly board_id: string
  readonly account: string
  readonly role: string
  readonly state: string
  readonly invited_by: string | null
  readonly invited_at: string | null
  readonly joined_at: string | null
}

interface InviteRow {
  readonly token: string
  readonly board_id: string
  readonly role: string
  readonly created_by: string
  readonly expires_at: string
  readonly used_by: string | null
  readonly used_at: string | null
}

interface ActivityRow {
  readonly id: string
  readonly board_id: string
  readonly actor_account: string
  readonly verb: string
  readonly target_kind: string
  readonly target_id: string
  readonly payload: string | null
  readonly at: string
}

function toBoard(row: BoardRow): Board {
  return {
    id: row.id,
    name: row.name,
    ownerAccount: row.owner_account,
    createdAt: row.created_at,
    archivedAt: row.archived_at,
  }
}

function toMember(row: MemberRow): BoardMember {
  return {
    boardId: row.board_id,
    account: row.account,
    role: row.role as BoardRole,
    state: row.state as MemberState,
    invitedBy: row.invited_by,
    invitedAt: row.invited_at,
    joinedAt: row.joined_at,
  }
}

function toInvite(row: InviteRow): BoardInvite {
  return {
    token: row.token,
    boardId: row.board_id,
    role: row.role as BoardRole,
    createdBy: row.created_by,
    expiresAt: row.expires_at,
    usedBy: row.used_by,
    usedAt: row.used_at,
  }
}

function toActivity(row: ActivityRow): ActivityEntry {
  return {
    id: row.id,
    boardId: row.board_id,
    actor: row.actor_account,
    verb: row.verb,
    targetKind: row.target_kind as ActivityEntry['targetKind'],
    targetId: row.target_id,
    payload: row.payload,
    at: row.at,
  }
}

/** 生成邀请 token(22 字符 base36)。 */
export function newInviteToken(random: () => number = Math.random): string {
  let out = ''
  while (out.length < 22) out += Math.floor(random() * 36 ** 6).toString(36).padStart(6, '0')
  return out.slice(0, 22)
}

/** 共享池存储。 */
export class SharedStore {
  readonly db: DatabaseSync
  readonly #now: () => number
  readonly #random: () => number

  constructor(db: DatabaseSync, now: () => number = () => Date.now(), random: () => number = Math.random) {
    this.db = db
    this.#now = now
    this.#random = random
  }

  /** 新建看板(所有者同时写入 active 成员行)。 */
  createBoard(input: { readonly name: string; readonly owner: string; readonly id?: string }): Board {
    const id = input.id ?? randomUUID()
    const stamp = new Date(this.#now()).toISOString()
    this.db.exec('SAVEPOINT board_create')
    try {
      this.db.prepare('INSERT INTO board (id, name, owner_account, created_at, archived_at) VALUES (?, ?, ?, ?, NULL)')
        .run(id, input.name, input.owner, stamp)
      this.db.prepare(
        `INSERT INTO board_member (board_id, account, role, state, invited_by, invited_at, joined_at)
         VALUES (?, ?, 'owner', 'active', NULL, ?, ?)`,
      ).run(id, input.owner, stamp, stamp)
      this.db.exec('RELEASE board_create')
    } catch (error) {
      this.db.exec('ROLLBACK TO board_create; RELEASE board_create')
      throw error
    }
    return { id, name: input.name, ownerAccount: input.owner, createdAt: stamp, archivedAt: null }
  }

  /** 读看板(不看成员状态;调用方负责 ACL)。 */
  getBoard(id: string): Board | undefined {
    const row = this.db.prepare('SELECT * FROM board WHERE id = ?').get(id) as unknown as BoardRow | undefined
    return row === undefined ? undefined : toBoard(row)
  }

  /** 某账号参与的看板(active 成员;按创建时间升序)。 */
  boardsOf(account: string): readonly Board[] {
    const rows = this.db.prepare(
      `SELECT b.* FROM board b JOIN board_member m ON m.board_id = b.id
       WHERE m.account = ? AND m.state = 'active' AND b.archived_at IS NULL
       ORDER BY b.created_at ASC`,
    ).all(account) as unknown as BoardRow[]
    return rows.map(toBoard)
  }

  /** 某看板的成员(含 invited/revoked;调用方决定展示口径)。 */
  listMembers(boardId: string): readonly BoardMember[] {
    const rows = this.db.prepare(
      'SELECT * FROM board_member WHERE board_id = ? ORDER BY CASE role WHEN \'owner\' THEN 0 WHEN \'editor\' THEN 1 ELSE 2 END, account ASC',
    ).all(boardId) as unknown as MemberRow[]
    return rows.map(toMember)
  }

  /** 某账号在某看板的成员行(任意状态)。 */
  memberOf(boardId: string, account: string): BoardMember | undefined {
    const row = this.db.prepare('SELECT * FROM board_member WHERE board_id = ? AND account = ?')
      .get(boardId, account) as unknown as MemberRow | undefined
    return row === undefined ? undefined : toMember(row)
  }

  /** 某账号收到的、尚未接受的邀请(跨看板)。 */
  pendingInvitesOf(account: string): readonly BoardMember[] {
    const rows = this.db.prepare(
      'SELECT * FROM board_member WHERE account = ? AND state = \'invited\' ORDER BY invited_at ASC',
    ).all(account) as unknown as MemberRow[]
    return rows.map(toMember)
  }

  /**
   * 写入/更新成员。
   *
   * 已存在时只更新角色与状态(再邀请 = 状态回 invited 或直接 active);
   * 不覆盖 `joined_at` 已有值。
   */
  upsertMember(input: {
    readonly boardId: string
    readonly account: string
    readonly role: BoardRole
    readonly state: MemberState
    readonly invitedBy: string | null
  }): BoardMember {
    const stamp = new Date(this.#now()).toISOString()
    const existing = this.memberOf(input.boardId, input.account)
    if (existing === undefined) {
      this.db.prepare(
        `INSERT INTO board_member (board_id, account, role, state, invited_by, invited_at, joined_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        input.boardId,
        input.account,
        input.role,
        input.state,
        input.invitedBy,
        stamp,
        input.state === 'active' ? stamp : null,
      )
    } else {
      this.db.prepare(
        `UPDATE board_member SET role = ?, state = ?, invited_by = COALESCE(?, invited_by),
           joined_at = CASE WHEN ? = 'active' AND joined_at IS NULL THEN ? ELSE joined_at END
         WHERE board_id = ? AND account = ?`,
      ).run(input.role, input.state, input.invitedBy, input.state, stamp, input.boardId, input.account)
    }
    const member = this.memberOf(input.boardId, input.account)
    if (member === undefined) throw new Error('成员写入后读不回来')
    return member
  }

  /** 改成员角色(仅 active 行有意义)。 */
  updateMemberRole(boardId: string, account: string, role: BoardRole): void {
    this.db.prepare('UPDATE board_member SET role = ? WHERE board_id = ? AND account = ?').run(role, boardId, account)
  }

  /** 移除成员(revoked;保留历史)。 */
  revokeMember(boardId: string, account: string): void {
    this.db.prepare('UPDATE board_member SET state = \'revoked\' WHERE board_id = ? AND account = ?')
      .run(boardId, account)
  }

  /** 看板改名。 */
  renameBoard(boardId: string, name: string): void {
    this.db.prepare('UPDATE board SET name = ? WHERE id = ?').run(name, boardId)
  }

  /** 归档看板(软删;成员列表与任务保留)。 */
  archiveBoard(boardId: string): void {
    this.db.prepare('UPDATE board SET archived_at = ? WHERE id = ?').run(new Date(this.#now()).toISOString(), boardId)
  }

  /** 生成邀请链接。 */
  createInvite(input: { readonly boardId: string; readonly role: BoardRole; readonly createdBy: string }): BoardInvite {
    const token = newInviteToken(this.#random)
    const expiresAt = new Date(this.#now() + INVITE_TTL_MS).toISOString()
    this.db.prepare('INSERT INTO board_invite (token, board_id, role, created_by, expires_at) VALUES (?, ?, ?, ?, ?)')
      .run(token, input.boardId, input.role, input.createdBy, expiresAt)
    return { token, boardId: input.boardId, role: input.role, createdBy: input.createdBy, expiresAt, usedBy: null, usedAt: null }
  }

  /** 读邀请(不看有效期;调用方判定)。 */
  getInvite(token: string): BoardInvite | undefined {
    const row = this.db.prepare('SELECT * FROM board_invite WHERE token = ?')
      .get(token) as unknown as InviteRow | undefined
    return row === undefined ? undefined : toInvite(row)
  }

  /** 核销邀请(单次使用)。 */
  consumeInvite(token: string, account: string): void {
    this.db.prepare('UPDATE board_invite SET used_by = ?, used_at = ? WHERE token = ? AND used_by IS NULL')
      .run(account, new Date(this.#now()).toISOString(), token)
  }

  /** 记一条活动。 */
  recordActivity(input: {
    readonly boardId: string
    readonly actor: string
    readonly verb: string
    readonly targetKind: ActivityEntry['targetKind']
    readonly targetId: string
    readonly payload?: string | null
  }): void {
    this.db.prepare(
      'INSERT INTO activity (id, board_id, actor_account, verb, target_kind, target_id, payload, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      randomUUID(),
      input.boardId,
      input.actor,
      input.verb,
      input.targetKind,
      input.targetId,
      input.payload ?? null,
      new Date(this.#now()).toISOString(),
    )
  }

  /** 读活动(倒序)。 */
  listActivity(boardId: string, limit: number = ACTIVITY_LIMIT): readonly ActivityEntry[] {
    const rows = this.db.prepare('SELECT * FROM activity WHERE board_id = ? ORDER BY at DESC LIMIT ?')
      .all(boardId, limit) as unknown as ActivityRow[]
    return rows.map(toActivity)
  }

  /** 某个看板作用域的任务存储。 */
  tasksFor(boardId: string): TaskStore {
    return new TaskStore(this.db, boardId, this.#now)
  }

  /** 关库。 */
  close(): void {
    this.db.close()
  }
}

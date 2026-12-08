import { describe, expect, it } from 'vitest'
import { OrchestrationDb } from '../orchestration-db'
import {
  clearFencedDispatchMailAmbiguous,
  isFencedDispatchMailAmbiguous,
  isFencedDispatchMailOffered,
  markFencedDispatchMailAmbiguous,
  markFencedDispatchMailHandedToTerminal
} from './fenced-dispatch-mail'

describe.skipIf(process.platform !== 'linux')('fenced_dispatch_mail schema migration', () => {
  function createLegacyDb(
    rows: { messageId: string; pastedAt: string | null; offeredAt: string | null }[]
  ) {
    const db = new OrchestrationDb(':memory:')
    db.db.exec(`
      CREATE TABLE fenced_dispatch_mail (
        operation_id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL UNIQUE,
        recipient_key TEXT NOT NULL,
        actor_issuer TEXT NOT NULL,
        actor_subject TEXT NOT NULL,
        actor_label TEXT NOT NULL,
        body TEXT NOT NULL,
        pasted_at TEXT,
        offered_at TEXT
      )
    `)
    for (const row of rows) {
      db.db
        .prepare(
          `INSERT INTO fenced_dispatch_mail
            (operation_id, message_id, recipient_key, actor_issuer, actor_subject, actor_label, body, pasted_at, offered_at)
           VALUES (?, ?, 'key', 'issuer', 'subject', 'label', 'body', ?, ?)`
        )
        .run(`op-${row.messageId}`, row.messageId, row.pastedAt, row.offeredAt)
    }
    return db
  }

  /** The base commit 4bd8b319750 schema: no pasted_at, no ambiguous_at. */
  function createBaseSchemaDb(rows: { messageId: string; offeredAt: string | null }[]) {
    const db = new OrchestrationDb(':memory:')
    db.db.exec(`
      CREATE TABLE fenced_dispatch_mail (
        operation_id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL UNIQUE,
        recipient_key TEXT NOT NULL,
        actor_issuer TEXT NOT NULL,
        actor_subject TEXT NOT NULL,
        actor_label TEXT NOT NULL,
        body TEXT NOT NULL,
        offered_at TEXT,
        acknowledged_at TEXT
      )
    `)
    for (const row of rows) {
      db.db
        .prepare(
          `INSERT INTO fenced_dispatch_mail
            (operation_id, message_id, recipient_key, actor_issuer, actor_subject, actor_label, body, offered_at)
           VALUES (?, ?, 'key', 'issuer', 'subject', 'label', 'body', ?)`
        )
        .run(`op-${row.messageId}`, row.messageId, row.offeredAt)
    }
    return db
  }

  it('backfills ambiguous_at for legacy rows pasted but never offered', () => {
    const db = createLegacyDb([
      { messageId: 'msg-legacy', pastedAt: '2026-12-01 00:00:00', offeredAt: null }
    ])
    try {
      // Schema initialization runs the migration on the first mail read.
      expect(isFencedDispatchMailOffered(db, 'msg-legacy')).toBe(false)
      expect(isFencedDispatchMailAmbiguous(db, 'msg-legacy')).toBe(true)
      const row = db.db
        .prepare('SELECT ambiguous_at FROM fenced_dispatch_mail WHERE message_id = ?')
        .get('msg-legacy') as { ambiguous_at: string | null }
      // The mark keeps the legacy paste time, not the migration time.
      expect(row.ambiguous_at).toBe('2026-12-01 00:00:00')
    } finally {
      db.close()
    }
  })

  it('leaves legacy rows that were offered or never pasted unambiguous', () => {
    const db = createLegacyDb([
      {
        messageId: 'msg-offered',
        pastedAt: '2026-12-01 00:00:00',
        offeredAt: '2026-12-01 00:00:01'
      },
      { messageId: 'msg-unpasted', pastedAt: null, offeredAt: null }
    ])
    try {
      expect(isFencedDispatchMailAmbiguous(db, 'msg-offered')).toBe(false)
      expect(isFencedDispatchMailAmbiguous(db, 'msg-unpasted')).toBe(false)
    } finally {
      db.close()
    }
  })

  it('marks every base-schema row that was never offered ambiguous at migration', () => {
    // The old process inserted the mail and may even have pasted it, but died before offered_at;
    // with no pasted_at column, an unoffered row cannot be told apart from a clean retry.
    const db = createBaseSchemaDb([
      { messageId: 'msg-base', offeredAt: null },
      { messageId: 'msg-base-offered', offeredAt: '2026-12-01 00:00:01' }
    ])
    try {
      // The first mail read runs the migration that adds ambiguous_at and backfills it.
      expect(isFencedDispatchMailAmbiguous(db, 'msg-base')).toBe(true)
      expect(isFencedDispatchMailAmbiguous(db, 'msg-base-offered')).toBe(false)
      const row = db.db
        .prepare('SELECT ambiguous_at FROM fenced_dispatch_mail WHERE message_id = ?')
        .get('msg-base') as { ambiguous_at: string | null }
      // The base schema kept no paste time, so the migration stamps the current time.
      expect(row.ambiguous_at).toEqual(expect.any(String))
    } finally {
      db.close()
    }
  })

  it('hands the mail to the terminal by setting offered_at and clearing ambiguous_at atomically', () => {
    const db = new OrchestrationDb(':memory:')
    try {
      // Any mail read initializes the schema first.
      isFencedDispatchMailAmbiguous(db, 'msg-1')
      db.db.exec(`
        INSERT INTO fenced_dispatch_mail
          (operation_id, message_id, recipient_key, actor_issuer, actor_subject, actor_label, body)
        VALUES ('op-1', 'msg-1', 'key', 'issuer', 'subject', 'label', 'body')
      `)
      markFencedDispatchMailAmbiguous(db, 'msg-1')
      expect(isFencedDispatchMailAmbiguous(db, 'msg-1')).toBe(true)

      markFencedDispatchMailHandedToTerminal(db, 'msg-1')
      expect(isFencedDispatchMailOffered(db, 'msg-1')).toBe(true)
      // One UPDATE cleared the write-ahead mark together with setting offered_at.
      expect(isFencedDispatchMailAmbiguous(db, 'msg-1')).toBe(false)
    } finally {
      db.close()
    }
  })

  it('clears the ambiguous mark for a proven zero-byte refusal so the retry stays clean', () => {
    const db = new OrchestrationDb(':memory:')
    try {
      isFencedDispatchMailAmbiguous(db, 'msg-2')
      db.db.exec(`
        INSERT INTO fenced_dispatch_mail
          (operation_id, message_id, recipient_key, actor_issuer, actor_subject, actor_label, body)
        VALUES ('op-2', 'msg-2', 'key', 'issuer', 'subject', 'label', 'body')
      `)
      markFencedDispatchMailAmbiguous(db, 'msg-2')
      clearFencedDispatchMailAmbiguous(db, 'msg-2')
      expect(isFencedDispatchMailAmbiguous(db, 'msg-2')).toBe(false)
      expect(isFencedDispatchMailOffered(db, 'msg-2')).toBe(false)
    } finally {
      db.close()
    }
  })

  it('rolls back ALTER TABLE atomically if legacy backfill fails mid-migration', () => {
    const db = new OrchestrationDb(':memory:')
    try {
      db.db.exec(`
        CREATE TABLE fenced_dispatch_mail (
          operation_id TEXT PRIMARY KEY,
          message_id TEXT NOT NULL UNIQUE,
          recipient_key TEXT NOT NULL,
          actor_issuer TEXT NOT NULL,
          actor_subject TEXT NOT NULL,
          actor_label TEXT NOT NULL,
          body TEXT NOT NULL,
          offered_at TEXT,
          acknowledged_at TEXT
        );
        INSERT INTO fenced_dispatch_mail
          (operation_id, message_id, recipient_key, actor_issuer, actor_subject, actor_label, body, offered_at)
        VALUES ('op-atomic', 'msg-atomic', 'key', 'issuer', 'subject', 'label', 'body', NULL);
        CREATE TRIGGER fail_backfill BEFORE UPDATE ON fenced_dispatch_mail
        BEGIN
          SELECT RAISE(ABORT, 'simulated crash after ALTER');
        END;
      `)
      expect(() => isFencedDispatchMailAmbiguous(db, 'msg-atomic')).toThrow(
        'simulated crash after ALTER'
      )
      // The savepoint rolled back ALTER TABLE too, so ambiguous_at was not left behind unbackfilled.
      const colAfterAbort = db.db
        .prepare(
          "SELECT 1 FROM pragma_table_info('fenced_dispatch_mail') WHERE name = 'ambiguous_at'"
        )
        .get()
      expect(colAfterAbort).toBeUndefined()

      db.db.exec('DROP TRIGGER fail_backfill')
      expect(isFencedDispatchMailAmbiguous(db, 'msg-atomic')).toBe(true)
    } finally {
      db.close()
    }
  })
})

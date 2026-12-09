import type { PtyStartupReplyDelivery } from './pty-startup-reply-delivery'
import {
  extractOnlyTerminalQueryReplies,
  isOscColorQueryReply,
  needsCookedEchoSafeQueryReply
} from '../../protocol/queries/terminal-query-reply'

/** Return true only after writing the whole payload. Cooked-echo-risk-only replies arm echo protection and bypass startup gating.
 * Keep CPR/DA/mixed payloads on the host’s ordered path so replies cannot splice into buffered startup commands; accepted writes retain caller order. */
export type QueryReplyDeliveryOutcome = 'not_matched' | 'accepted' | 'rejected'

export function deliverTerminalQueryReplyPayloadOutcome(
  data: string,
  delivery: Pick<PtyStartupReplyDelivery, 'answer'>,
  suppressOscColorReplies = false
): QueryReplyDeliveryOutcome {
  const replies = extractOnlyTerminalQueryReplies(data)
  if (!replies || !replies.every(needsCookedEchoSafeQueryReply)) {
    return 'not_matched'
  }
  let allAccepted = replies.length > 0
  for (const reply of replies) {
    const accepted =
      (suppressOscColorReplies && isOscColorQueryReply(reply)) || delivery.answer(reply)
    allAccepted = allAccepted && accepted
  }
  return allAccepted ? 'accepted' : 'rejected'
}

export function deliverTerminalQueryReplyPayload(
  data: string,
  delivery: Pick<PtyStartupReplyDelivery, 'answer'>,
  suppressOscColorReplies = false
): boolean {
  return (
    deliverTerminalQueryReplyPayloadOutcome(data, delivery, suppressOscColorReplies) === 'accepted'
  )
}

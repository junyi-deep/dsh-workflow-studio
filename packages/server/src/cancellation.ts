import type { FastifyReply } from 'fastify'

/** Node closes the incoming stream after a complete request body, even if the
 * client is waiting for the result. The outgoing stream distinguishes that
 * ordinary case from a disconnected caller. */
export function responseSignal(reply: FastifyReply): AbortSignal {
  const controller = new AbortController()
  const closed = () => {
    if (!reply.raw.writableFinished) controller.abort()
  }
  if (reply.raw.destroyed) closed()
  else reply.raw.once('close', closed)
  return controller.signal
}

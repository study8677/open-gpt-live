import { WS_EVENTS, type ClientMessage } from "@open-gpt-live/protocol";

type SocketSender = Pick<WebSocket, "readyState" | "send">;

export function sendRaw(socket: SocketSender, message: ClientMessage): boolean {
  if (socket.readyState !== WebSocket.OPEN) {
    return false;
  }

  try {
    socket.send(JSON.stringify(message));
    return true;
  } catch {
    return false;
  }
}

/** Apply the local text turn only after the socket accepts the frame. This
 * does not wait for a gateway response or retry a disconnected send. */
export function sendTextTurn(
  socket: SocketSender,
  requestId: string,
  text: string,
  commit: () => void
): boolean {
  if (!sendRaw(socket, { type: WS_EVENTS.USER_TEXT, requestId, text })) {
    return false;
  }

  commit();
  return true;
}

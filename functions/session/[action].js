import { handleSession } from "../../session-bridge.mjs";

export function onRequest({ request, params }) {
  return handleSession(request, params.action);
}

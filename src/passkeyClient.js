import { startAuthentication, startRegistration } from "@simplewebauthn/browser";

const endpoint = "/.netlify/functions/passkey-auth";

export function passkeySupported() {
  return typeof window !== "undefined" && window.isSecureContext &&
    typeof window.PublicKeyCredential !== "undefined" &&
    !!navigator.credentials?.create && !!navigator.credentials?.get;
}

export async function passkeyRequest(action, payload = {}, user = null) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const headers = { "Content-Type": "application/json" };
    if (user) headers.Authorization = "Bearer " + await user.getIdToken();
    const response = await fetch(endpoint, {
      method: "POST", headers, body: JSON.stringify({ action, ...payload }),
      cache: "no-store", signal: controller.signal,
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || "Passkey service unavailable. Your password still works.");
    return result;
  } catch (error) {
    if (error.name === "AbortError") throw new Error("Passkey request timed out. Please try again or use your password.");
    throw error;
  } finally { clearTimeout(timeout); }
}

export async function authenticatePasskey() {
  const { id, options } = await passkeyRequest("loginStart");
  const response = await startAuthentication({ optionsJSON: options });
  const result = await passkeyRequest("loginFinish", { id, response });
  if (!result.token) throw new Error("Passkey sign-in was unsuccessful. Please use your password.");
  return result.token;
}

export async function registerPasskey(user, label, isCurrent = () => true) {
  const { id, options } = await passkeyRequest("registerStart", {}, user);
  const response = await startRegistration({ optionsJSON: options });
  if (!isCurrent()) throw new Error("Your session ended. Sign in again to register a passkey.");
  return passkeyRequest("registerFinish", { id, response, label }, user);
}

export function passkeyError(error) {
  if (["NotAllowedError", "AbortError"].includes(error?.name) || error?.code === "ERROR_CEREMONY_ABORTED")
    return "Passkey prompt cancelled or unavailable. You can still use your password.";
  if (error?.name === "InvalidStateError")
    return "This passkey may already exist. Use a different passkey or remove the old registration.";
  return error?.message || "Passkey operation failed. Please try again.";
}

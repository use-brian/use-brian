/** Build the init only: callers own the URL and the response contract. */
export function jsonRequest(method: "POST" | "PATCH" | "PUT" | "DELETE", body: unknown): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

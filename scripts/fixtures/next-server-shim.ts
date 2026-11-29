/**
 * Test-only `next/server` shim for the bundled focused acceptance script.
 *
 * The real Next module is resolved only by the framework build; a plain Node
 * ESM process cannot resolve `next/server`'s internal `next/headers` import.
 * This shim provides only the static `NextResponse.json` used by the route
 * handlers under test. It is never imported by application source.
 */
export class NextResponse extends Response {
  static json(body: unknown, init?: ResponseInit): NextResponse {
    const headers = new Headers(init?.headers);
    if (!headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    return new NextResponse(JSON.stringify(body), {
      status: init?.status ?? 200,
      statusText: init?.statusText,
      headers,
    });
  }
}

export type NextRequest = Request;

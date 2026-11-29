import { handleLocalStoryGeneration } from "@/lib/local-models/storyGeneration";

export const runtime = "nodejs";

export async function POST(request: Request, context: { params: Promise<{ operation: string }> }): Promise<Response> {
  return handleLocalStoryGeneration(request, (await context.params).operation);
}

import { handleLocalModels } from "@/lib/local-models/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type LocalModelsRouteContext = {
  params: Promise<{ path?: string[] | string }>;
};

async function routeParts(context: LocalModelsRouteContext): Promise<string[]> {
  const params = await context.params;
  const value = params?.path;
  if (Array.isArray(value)) return value.filter((part): part is string => typeof part === "string");
  return typeof value === "string" ? [value] : [];
}

export async function GET(
  request: Request,
  context: LocalModelsRouteContext,
): Promise<Response> {
  return handleLocalModels(request, await routeParts(context));
}

export async function POST(
  request: Request,
  context: LocalModelsRouteContext,
): Promise<Response> {
  return handleLocalModels(request, await routeParts(context));
}

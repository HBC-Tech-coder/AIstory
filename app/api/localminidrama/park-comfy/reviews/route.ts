import {
  handleParkComfyReviewsGet,
  handleParkComfyReviewsPost,
} from "@/lib/localminidrama/park-comfy/reviewsRoute";

export const runtime = "nodejs";

export async function GET(request: Request) {
  return handleParkComfyReviewsGet(request);
}

export async function POST(request: Request) {
  return handleParkComfyReviewsPost(request);
}

import { apiEventMessages } from "@/lib/api-locale";
import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/authz";
import { prisma } from "@/lib/prisma";
import { deleteImage } from "@/lib/s3";
import { patchEvent, updateSchema } from "@/lib/patch-event";

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const messages = apiEventMessages(request);
  if (!(await requireAdmin())) return NextResponse.json({ error: messages.unauthorized }, { status: 403 });
  const parsed = updateSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success || !Object.keys(parsed.data).length) return NextResponse.json({ error: messages.invalidUpdate }, { status: 400 });
  const { id } = await params;
  return patchEvent(request, id, parsed.data);
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const messages = apiEventMessages(request);
  if (!(await requireAdmin())) return NextResponse.json({ error: messages.unauthorized }, { status: 403 });
  const { id } = await params;
  const event = await prisma.event.findUnique({ where: { id }, select: { id: true, images: { select: { objectKey: true } } } });
  if (!event) return NextResponse.json({ error: messages.eventNotFound }, { status: 404 });
  await prisma.event.delete({ where: { id } });
  const deletions = await Promise.allSettled(event.images.map((image) => deleteImage(image.objectKey)));
  const remaining = event.images.filter((_, index) => deletions[index].status === "rejected");
  if (remaining.length) {
    console.error("Oggetti S3 da rimuovere dopo eliminazione evento", { eventId: id, keys: remaining.map((image) => image.objectKey) });
    return NextResponse.json({ ok: true, warning: messages.imagesNotRemoved });
  }
  return NextResponse.json({ ok: true });
}

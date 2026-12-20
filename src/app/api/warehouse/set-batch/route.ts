import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { Prisma } from "@prisma/client";
import { hasWriteAccess, roundFloat } from "@/lib/utils";

/**
 * POST /api/warehouse/set-batch
 *
 * Sets / corrects / splits the batch number of ONE product at ONE rack position
 * (all stock records of that product at that position that currently have `oldBatch`).
 *
 * Body (either form):
 *   { productId, palletPositionId, oldBatch, newBatch }                         -> whole quantity gets one batch
 *   { productId, palletPositionId, oldBatch, splits: [{ batch, qty }, ...] }    -> quantity split over batches
 *
 * Consistency rules (analytics groups stock + movement history by product + position + batch):
 *  - The FIRST split batch keeps the existing stock records; those records, their movement
 *    history and their picking lines are re-tagged to it (same as a plain rename).
 *  - Every other split batch gets a NEW stock record carved out of the existing records'
 *    UNRESERVED quantity (stock reserved for a waiting delivery order is never moved).
 *  - For each split a balancing pair of "adjustment" movements is written
 *    (first batch: +qty, new batch: -qty). In analytics they cancel out exactly, so every
 *    past and present stock figure stays identical. Total quantity never changes.
 *  - An audit movement ("batch_update", qty 0) is recorded.
 */

type Split = { batch: string; qty: number };

export async function POST(req: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (!hasWriteAccess(session.user as any, "/dashboard/warehouse")) {
      return NextResponse.json({ error: "You do not have permission to edit the warehouse." }, { status: 403 });
    }

    const body = await req.json().catch(() => ({}));
    const productId = typeof body.productId === "string" ? body.productId : "";
    const palletPositionId = typeof body.palletPositionId === "string" ? body.palletPositionId : "";
    const oldBatchRaw = typeof body.oldBatch === "string" ? body.oldBatch.trim() : "";
    const oldBatch = oldBatchRaw === "" ? null : oldBatchRaw;

    if (!productId || !palletPositionId) {
      return NextResponse.json({ error: "productId and palletPositionId are required." }, { status: 400 });
    }

    // Normalise input into a list of splits (qty filled in later for the single-batch form)
    let splits: Split[] | null = null;
    let singleBatch: string | null = null;
    if (Array.isArray(body.splits)) {
      splits = body.splits.map((s: any) => ({
        batch: typeof s?.batch === "string" ? s.batch.trim() : "",
        qty: Number(s?.qty),
      }));
    } else {
      singleBatch = typeof body.newBatch === "string" ? body.newBatch.trim() : "";
    }

    const allBatches = splits ? splits.map((s) => s.batch) : [singleBatch as string];
    if (allBatches.length === 0 || allBatches.some((b) => !b)) {
      return NextResponse.json({ error: "Batch number is required." }, { status: 400 });
    }
    if (allBatches.some((b) => b.length > 50)) {
      return NextResponse.json({ error: "Batch number is too long (max 50 characters)." }, { status: 400 });
    }
    if (splits) {
      if (splits.length > 20) {
        return NextResponse.json({ error: "Too many batches (max 20)." }, { status: 400 });
      }
      if (splits.some((s) => !Number.isInteger(s.qty) || s.qty <= 0)) {
        return NextResponse.json({ error: "Each batch needs a whole quantity greater than 0." }, { status: 400 });
      }
      const seen = new Set<string>();
      for (const s of splits) {
        const k = s.batch.toUpperCase();
        if (seen.has(k)) return NextResponse.json({ error: `Batch "${s.batch}" is listed twice.` }, { status: 400 });
        seen.add(k);
      }
    }
    if (!splits && oldBatch !== null && oldBatch === singleBatch) {
      return NextResponse.json({ error: "The batch number is unchanged." }, { status: 400 });
    }

    const batchWhere =
      oldBatch === null
        ? { OR: [{ batchNumber: null }, { batchNumber: "" }] }
        : { batchNumber: oldBatch };

    const userId = (session.user as any)?.id || null;

    const result = await prisma.$transaction(
      async (tx) => {
        // Lock the affected stock rows so a pick / move cannot run at the same time
        await tx.$queryRaw(
          oldBatch === null
            ? Prisma.sql`SELECT id FROM "StockLedger" WHERE "productId" = ${productId} AND "palletPositionId" = ${palletPositionId} AND ("batchNumber" IS NULL OR "batchNumber" = '') FOR UPDATE`
            : Prisma.sql`SELECT id FROM "StockLedger" WHERE "productId" = ${productId} AND "palletPositionId" = ${palletPositionId} AND "batchNumber" = ${oldBatch} FOR UPDATE`
        );

        const ledgers = await tx.stockLedger.findMany({
          where: { productId, palletPositionId, ...batchWhere },
          include: { product: { select: { sizeLiter: true } } },
          orderBy: [{ inboundDate: "desc" }, { createdAt: "desc" }],
        });
        if (ledgers.length === 0) throw new Error("NOT_FOUND");

        const totalQty = ledgers.reduce((s, l) => s + l.quantity, 0);
        const reservedQty = ledgers.reduce((s, l) => s + l.reservedQty, 0);
        const plan: Split[] = splits ?? [{ batch: singleBatch as string, qty: totalQty }];

        const planTotal = plan.reduce((s, p) => s + p.qty, 0);
        if (planTotal !== totalQty) {
          throw new Error(`QTY_MISMATCH:${totalQty}`);
        }
        const primary = plan[0];
        const moved = plan.slice(1);
        const movedQty = moved.reduce((s, p) => s + p.qty, 0);
        if (movedQty > totalQty - reservedQty) {
          throw new Error(`RESERVED:${totalQty - reservedQty}:${reservedQty}`);
        }

        const ledgerIds = ledgers.map((l) => l.id);

        // 1) Re-tag the existing group (stock, history, picking lines) to the first batch
        const stock = await tx.stockLedger.updateMany({
          where: { id: { in: ledgerIds } },
          data: { batchNumber: primary.batch },
        });
        const movements = await tx.stockMovement.updateMany({
          where: { productId, palletPositionId, ...batchWhere },
          data: { batchNumber: primary.batch },
        });
        const picking = await tx.dOPickingItem.updateMany({
          where: { stockLedgerId: { in: ledgerIds } },
          data: { batchNumber: primary.batch },
        });

        // 2) Carve the other batches out of UNRESERVED quantity (newest records first, so the
        //    oldest stock keeps the first batch)
        const free = ledgers.map((l) => ({ l, free: l.quantity - l.reservedQty }));
        let created = 0;
        for (const part of moved) {
          let need = part.qty;
          for (const f of free) {
            if (need <= 0) break;
            if (f.free <= 0) continue;
            const take = Math.min(need, f.free);
            const size = f.l.product?.sizeLiter || 0;

            f.l.quantity -= take;
            f.free -= take;
            await tx.stockLedger.update({
              where: { id: f.l.id },
              data: { quantity: f.l.quantity, quantityLiter: roundFloat(f.l.quantity * size, 2) },
            });
            await tx.stockLedger.create({
              data: {
                productId,
                palletPositionId,
                batchNumber: part.batch,
                quantity: take,
                quantityLiter: roundFloat(take * size, 2),
                inboundDate: f.l.inboundDate,
                inboundReceiptId: f.l.inboundReceiptId,
              },
            });
            created++;
            need -= take;
          }
          if (need > 0) throw new Error("RESERVED_RACE");

          // Balancing pair: cancels out in analytics (first batch -qty there, +qty here)
          const note = `Batch split: ${part.qty} pcs moved from ${primary.batch} to ${part.batch}`;
          await tx.stockMovement.create({
            data: {
              productId, palletPositionId, movementType: "adjustment",
              quantity: part.qty, quantityBefore: 0, quantityAfter: 0,
              batchNumber: primary.batch, referenceType: "batch_split", notes: note, performedById: userId,
            },
          });
          await tx.stockMovement.create({
            data: {
              productId, palletPositionId, movementType: "adjustment",
              quantity: -part.qty, quantityBefore: 0, quantityAfter: 0,
              batchNumber: part.batch, referenceType: "batch_split", notes: note, performedById: userId,
            },
          });
        }

        // 3) Audit entry (ignored by analytics)
        await tx.stockMovement.create({
          data: {
            productId,
            palletPositionId,
            movementType: "batch_update",
            quantity: 0,
            quantityBefore: totalQty,
            quantityAfter: totalQty,
            batchNumber: primary.batch,
            referenceType: "batch_update",
            notes: `Batch ${oldBatch ?? "(none)"} -> ${plan.map((p) => `${p.batch} (${p.qty} pcs)`).join(", ")}`,
            performedById: userId,
          },
        });

        return {
          stockRecords: stock.count,
          newStockRecords: created,
          movementRecords: movements.count,
          pickingLines: picking.count,
          totalQty,
          batches: plan,
        };
      },
      { maxWait: 10000, timeout: 30000 }
    );

    return NextResponse.json({ success: true, batchNumber: result.batches[0].batch, ...result });
  } catch (error: any) {
    const msg: string = error?.message || "";
    if (msg === "NOT_FOUND") {
      return NextResponse.json(
        { error: "No stock found for this product/position with that batch. Refresh the page and try again." },
        { status: 404 }
      );
    }
    if (msg.startsWith("QTY_MISMATCH:")) {
      return NextResponse.json(
        { error: `The batch quantities must add up to exactly ${msg.split(":")[1]} pcs.` },
        { status: 400 }
      );
    }
    if (msg.startsWith("RESERVED:")) {
      const [, freeQty, reserved] = msg.split(":");
      return NextResponse.json(
        { error: `${reserved} pcs are reserved for a waiting delivery order and must stay in the first batch. You can split off at most ${freeQty} pcs.` },
        { status: 400 }
      );
    }
    if (msg === "RESERVED_RACE") {
      return NextResponse.json({ error: "Stock changed while saving. Refresh the page and try again." }, { status: 409 });
    }
    console.error("POST /api/warehouse/set-batch error:", error);
    return NextResponse.json({ error: msg || "Internal server error" }, { status: 500 });
  }
}

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";

/**
 * Parse a delivery date sent as "YYYY-MM-DD" (from <input type="date">).
 * Stored as midnight WITA (UTC+8), the timezone the app displays dates in.
 */
function parseDeliveryDate(value: unknown): Date | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value.trim())) return null;
  const d = new Date(`${value.trim()}T00:00:00+08:00`);
  return isNaN(d.getTime()) ? null : d;
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;

    const doRecord = await prisma.deliveryOrder.findUnique({ where: { id } });

    if (!doRecord) {
      return NextResponse.json({ error: "Delivery Order not found." }, { status: 404 });
    }

    if (doRecord.status !== "delivered") {
      return NextResponse.json(
        { error: "Delivery Order must be in Picked status before marking as Delivered." },
        { status: 400 }
      );
    }

    const body = await req.json().catch(() => ({}));
    const { driverId } = body;

    // Required manual inputs from the driver
    const deliveryDate = parseDeliveryDate(body.deliveryDate);
    const deliveryTicketNo =
      typeof body.deliveryTicketNo === "string" ? body.deliveryTicketNo.trim() : "";

    if (!deliveryDate) {
      return NextResponse.json(
        { error: "Delivery date is required (format YYYY-MM-DD)." },
        { status: 400 }
      );
    }
    if (!deliveryTicketNo) {
      return NextResponse.json(
        { error: "Delivery ticket number is required." },
        { status: 400 }
      );
    }
    if (deliveryTicketNo.length > 100) {
      return NextResponse.json(
        { error: "Delivery ticket number is too long (max 100 characters)." },
        { status: 400 }
      );
    }

    const updated = await prisma.$transaction(async (tx) => {
      const order = await tx.deliveryOrder.update({
        where: { id },
        data: {
          status: "on_delivery",
          shippedAt: new Date(),
          deliveryDate,
          ...(driverId ? { driverId } : {}),
        },
      });

      // Delivery ticket (surat jalan) number is kept on the linked pick list
      if (doRecord.deliveryTicketId) {
        await tx.deliveryTicket.update({
          where: { id: doRecord.deliveryTicketId },
          data: { delnoteNumber: deliveryTicketNo },
        });
      }

      return order;
    });

    return NextResponse.json(
      { success: true, deliveryOrder: updated, deliveryTicketNo },
      { status: 200 }
    );
  } catch (error: any) {
    console.error("POST /api/delivery-orders/[id]/mark-delivered error:", error);
    return NextResponse.json(
      { error: error.message || "Internal server error" },
      { status: 500 }
    );
  }
}

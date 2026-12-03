import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/admin-auth';
import { ObjectId } from 'mongodb';

export const dynamic = 'force-dynamic';

const VALID_STATUSES = new Set(['pending', 'approved', 'rejected']);

function escapeRegex(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function csvEscape(val: unknown): string {
  const s = String(val ?? '');
  return '"' + s.replaceAll('"', '""') + '"';
}

export async function GET(req: NextRequest) {
  const auth = await requireAdmin();
  if (!auth.ok) return NextResponse.json({ error: auth.message }, { status: auth.status });

  if (!auth.db) {
    return NextResponse.json({
      submissions: [],
      error: 'MongoDB is not connected. Please verify your MONGODB_URI and make sure MongoDB Atlas Network Access allows 0.0.0.0/0 (all IPs).'
    }, { status: 503 });
  }

  try {
    const searchParams = req.nextUrl.searchParams;
    const format = (searchParams.get('format') || 'json').trim().toLowerCase();
    const statusParam = (searchParams.get('status') || 'all').trim().toLowerCase();
    const q = (searchParams.get('q') || '').trim();

    const filter: Record<string, unknown> = {};
    if (statusParam !== 'all' && VALID_STATUSES.has(statusParam)) {
      filter.status = statusParam;
    }

    if (q) {
      const cleanQ = q.replace(/^@+/, '');
      const rx = new RegExp(escapeRegex(cleanQ), 'i');
      filter.$or = [
        { wallet_address: rx },
        { x_username: rx },
        { reply_link: rx }
      ];
    }

    const col = auth.db.collection('submissions');

    // Full streaming CSV export — NO row limit, exports every matching submission safely
    if (format === 'csv') {
      const cursor = col.find(filter).sort({ _id: -1 });
      const encoder = new TextEncoder();
      const fields = ['wallet_address', 'x_username', 'reply_link', 'status', 'created_at'];

      const stream = new ReadableStream({
        async start(controller) {
          try {
            controller.enqueue(encoder.encode(fields.join(',') + '\n'));
            for await (const doc of cursor) {
              const createdAt =
                doc.created_at instanceof Date
                  ? doc.created_at.toISOString()
                  : String(doc.created_at ?? '');
              const line = [
                doc.wallet_address ?? '',
                doc.x_username ?? '',
                doc.reply_link ?? '',
                doc.status ?? 'pending',
                createdAt
              ]
                .map(csvEscape)
                .join(',');
              controller.enqueue(encoder.encode(line + '\n'));
            }
            controller.close();
          } catch (err) {
            controller.error(err);
          } finally {
            await cursor.close().catch(() => {});
          }
        },
        async cancel() {
          await cursor.close().catch(() => {});
        }
      });

      const statusSlug = VALID_STATUSES.has(statusParam) ? statusParam : 'all';
      const filename = q
        ? `buzquitos-whitelist-submissions-${statusSlug}-filtered.csv`
        : `buzquitos-whitelist-submissions-${statusSlug}.csv`;

      return new NextResponse(stream, {
        status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${filename}"`,
          'Cache-Control': 'no-store'
        }
      });
    }

    // Paginated JSON view with exact database-wide counts (no 1,000 cap)
    const page = Math.max(1, Number.parseInt(searchParams.get('page') || '1', 10) || 1);
    const pageSize = Math.min(
      500,
      Math.max(25, Number.parseInt(searchParams.get('pageSize') || '100', 10) || 100)
    );

    const [statusAgg, filteredTotal, list] = await Promise.all([
      col
        .aggregate<{ _id: string | null; count: number }>([
          { $group: { _id: '$status', count: { $sum: 1 } } }
        ])
        .toArray(),
      col.countDocuments(filter),
      col
        .find(filter)
        .sort({ _id: -1 })
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .toArray()
    ]);

    const counts = { total: 0, pending: 0, approved: 0, rejected: 0 };
    for (const row of statusAgg) {
      const c = Number(row.count) || 0;
      counts.total += c;
      if (row._id === 'approved') counts.approved += c;
      else if (row._id === 'rejected') counts.rejected += c;
      else counts.pending += c;
    }

    const submissions = list.map(doc => ({
      id: doc._id.toString(),
      wallet_address: doc.wallet_address,
      x_username: doc.x_username,
      reply_link: doc.reply_link || null,
      status: doc.status,
      created_at: doc.created_at instanceof Date ? doc.created_at.toISOString() : doc.created_at
    }));

    const totalPages = Math.max(1, Math.ceil(filteredTotal / pageSize));

    return NextResponse.json({
      submissions,
      counts,
      pagination: {
        page: Math.min(page, totalPages),
        pageSize,
        total: filteredTotal,
        totalPages
      }
    });
  } catch (error) {
    console.error('Error fetching submissions:', error);
    return NextResponse.json({ error: 'Could not load submissions.' }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  const auth = await requireAdmin();
  if (!auth.ok) return NextResponse.json({ error: auth.message }, { status: auth.status });
  if (!auth.db) return NextResponse.json({ error: 'Database unavailable.' }, { status: 503 });

  try {
    const { id, status } = await req.json();
    if (!id || !['pending', 'approved', 'rejected'].includes(status)) {
      return NextResponse.json({ error: 'Invalid update.' }, { status: 400 });
    }

    const query = ObjectId.isValid(id) ? { _id: new ObjectId(id) } : { _id: id };
    const res = await auth.db.collection('submissions').updateOne(query as any, {
      $set: { status, updated_at: new Date() }
    });

    if (res.matchedCount === 0) {
      return NextResponse.json({ error: 'Submission not found.' }, { status: 404 });
    }

    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error('Error updating submission:', error);
    return NextResponse.json({ error: 'Could not update submission.' }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  const auth = await requireAdmin();
  if (!auth.ok) return NextResponse.json({ error: auth.message }, { status: auth.status });
  if (!auth.db) return NextResponse.json({ error: 'Database unavailable.' }, { status: 503 });

  try {
    const id = req.nextUrl.searchParams.get('id');
    if (!id) return NextResponse.json({ error: 'Missing submission id.' }, { status: 400 });

    const query = ObjectId.isValid(id) ? { _id: new ObjectId(id) } : { _id: id };
    await auth.db.collection('submissions').deleteOne(query as any);

    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error('Error deleting submission:', error);
    return NextResponse.json({ error: 'Could not delete submission.' }, { status: 500 });
  }
}

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticate, requireRoles } from '../middleware/auth';
import * as reports from '../services/reports.service';
import * as eodReports from '../services/eodReports.service';
import * as expenses from '../services/expenses.service';
import * as products from '../services/products.service';
import * as ownerMoney from '../services/ownerMoney.service';
import type { JwtUser } from '../types';

const ownerOnly = [authenticate, requireRoles('super_admin', 'manager')];

export async function ownerRoutes(app: FastifyInstance) {
  app.get('/owner/dashboard', { preHandler: ownerOnly }, async (request) => {
    const query = request.query as { startDate?: string; endDate?: string };
    return reports.getOwnerDashboard(app.db, query);
  });

  app.get('/owner/sales', { preHandler: ownerOnly }, async (request) => {
    const query = request.query as {
      startDate?: string;
      endDate?: string;
      limit?: string;
      search?: string;
    };
    return reports.listOwnerSales(app.db, {
      startDate: query.startDate,
      endDate: query.endDate,
      limit: query.limit ? parseInt(query.limit, 10) : undefined,
      search: query.search,
    });
  });

  app.get('/owner/top-products', { preHandler: ownerOnly }, async (request) => {
    const query = request.query as { startDate?: string; endDate?: string; limit?: string };
    return reports.getTopProducts(app.db, {
      startDate: query.startDate,
      endDate: query.endDate,
      limit: query.limit ? parseInt(query.limit, 10) : undefined,
    });
  });

  // Served by api/v1/owner/products.ts on Vercel; without this the Products tab 500s
  // in local dev (VITE_API_URL points the portal here).
  app.get('/owner/products', { preHandler: ownerOnly }, async (request) => {
    const query = request.query as { search?: string; limit?: string };
    return products.getOwnerProducts(app.db, {
      search: query.search,
      limit: query.limit ? parseInt(query.limit, 10) : undefined,
    });
  });

  app.get('/owner/sales-trend', { preHandler: ownerOnly }, async (request) => {
    const query = request.query as { startDate?: string; endDate?: string };
    return reports.getSalesTrend(app.db, query);
  });

  // End of Day reports: submitted by the tills; the owner can also enter a missed day,
  // move a close to the day it belongs to, and bring back a replaced one.
  app.get('/owner/eod-reports', { preHandler: ownerOnly }, async (request) => {
    const query = request.query as { startDate?: string; endDate?: string; limit?: string; replaced?: string };
    if (query.replaced === '1') return eodReports.listReplacedDayCloses(app.db, query);
    return eodReports.listEodReports(app.db, {
      startDate: query.startDate,
      endDate: query.endDate,
      limit: query.limit ? parseInt(query.limit, 10) : undefined,
    });
  });

  app.get('/owner/eod-reports/:id', { preHandler: ownerOnly }, async (request) => {
    const { id } = request.params as { id: string };
    return eodReports.getEodReport(app.db, id);
  });

  app.post('/owner/eod-reports', { preHandler: ownerOnly }, async (request, reply) => {
    const user = request.user as JwtUser;
    const result = await eodReports.createOwnerDayClose(app.db, user, (request.body ?? {}) as Record<string, unknown>);
    if (!result.success) reply.code(result.conflict ? 409 : 400);
    return result;
  });

  app.patch('/owner/eod-reports/:id', { preHandler: ownerOnly }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const result = await eodReports.moveDayClose(app.db, id, (request.body ?? {}) as Record<string, unknown>);
    if (!result.success) reply.code(result.conflict ? 409 : result.error === 'Report not found' ? 404 : 400);
    return result;
  });

  // ── Cash expenses ──────────────────────────────────────────────────────
  app.get('/owner/expense-categories', { preHandler: ownerOnly }, async () => {
    return expenses.listExpenseCategories(app.db);
  });

  app.get('/owner/expenses', { preHandler: ownerOnly }, async (request) => {
    const query = request.query as { startDate?: string; endDate?: string; limit?: string };
    return expenses.listOwnerExpenses(app.db, {
      startDate: query.startDate,
      endDate: query.endDate,
      limit: query.limit ? parseInt(query.limit, 10) : undefined,
    });
  });

  app.post('/owner/expenses', { preHandler: ownerOnly }, async (request) => {
    const user = request.user as JwtUser;
    const body = z
      .object({
        categoryId: z.string().min(1),
        amount: z.number(),
        notes: z.string().optional(),
        expenseDate: z.string().optional(),
      })
      .parse(request.body);
    return expenses.createExpense(app.db, { id: user.id, name: user.name, role: user.role }, body);
  });

  // Owner corrections — served by api/v1/owner/[...path].ts on Vercel.
  app.patch('/owner/expenses/:id', { preHandler: ownerOnly }, async (request) => {
    const user = request.user as JwtUser;
    const { id } = request.params as { id: string };
    const body = z
      .object({
        categoryId: z.string().min(1).optional(),
        amount: z.number().optional(),
        notes: z.string().nullable().optional(),
        expenseDate: z.string().optional(),
      })
      .parse(request.body);
    return expenses.updateExpense(app.db, { id: user.id, name: user.name, role: user.role }, id, body);
  });

  app.delete('/owner/expenses/:id', { preHandler: ownerOnly }, async (request) => {
    const user = request.user as JwtUser;
    const { id } = request.params as { id: string };
    return expenses.deleteExpense(app.db, { id: user.id, name: user.name, role: user.role }, id);
  });

  // ── Owner's money (cash in hand + bank) — served by api/owner.ts on Vercel ──
  app.get('/owner/money', { preHandler: ownerOnly }, async (request) => {
    const query = request.query as { startDate?: string; endDate?: string; today?: string };
    return ownerMoney.getOwnerMoney(app.db, query);
  });

  app.put('/owner/money/opening', { preHandler: ownerOnly }, async (request) => {
    const user = request.user as JwtUser;
    const body = z.object({ cash: z.number(), bank: z.number(), date: z.string() }).parse(request.body);
    return ownerMoney.setOwnerMoneyOpenings(app.db, { id: user.id }, body);
  });

  const moneyEntryBody = z.object({
    kind: z.enum(['in', 'out', 'transfer']).optional(),
    account: z.enum(['cash', 'bank']).optional(),
    amount: z.number().optional(),
    category: z.string().nullable().optional(),
    payee: z.string().nullable().optional(),
    notes: z.string().nullable().optional(),
    entryDate: z.string().optional(),
  });

  app.post('/owner/money/entries', { preHandler: ownerOnly }, async (request) => {
    const user = request.user as JwtUser;
    return ownerMoney.createOwnerMoneyEntry(app.db, { id: user.id }, moneyEntryBody.parse(request.body));
  });

  app.patch('/owner/money/entries/:id', { preHandler: ownerOnly }, async (request) => {
    const { id } = request.params as { id: string };
    return ownerMoney.updateOwnerMoneyEntry(app.db, id, moneyEntryBody.parse(request.body));
  });

  app.delete('/owner/money/entries/:id', { preHandler: ownerOnly }, async (request) => {
    const { id } = request.params as { id: string };
    return ownerMoney.deleteOwnerMoneyEntry(app.db, id);
  });
}

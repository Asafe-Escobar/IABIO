import { describe, expect, it } from 'vitest';
import {
  computeSlots,
  FOLLOWUP_FALLBACK,
  GoogleCalendar,
  InternalCalendar,
  LangfuseTracer,
  planFollowup,
  processFollowup,
  processReminders,
  processTurn,
  reminderText,
  runTurn,
  SlotTakenError,
  type CalendarProvider,
} from '../src/index.js';
import { approve, FakeAgentApi, FakeAnthropic, FakeEmbedder, finalResponse, jsonResponse, makeContext, msg, toolUseResponse } from '../src/testing/index.js';

// Monday 2026-12-21 09:00 in São Paulo (UTC-3).
const NOW = new Date('2026-12-21T12:00:00Z');
const TZ = 'America/Sao_Paulo';
const HOURS = { start: '08:00', end: '20:00', weekdays: [1, 2, 3, 4, 5] };
const SETTINGS = { durationMinutes: 30, minNoticeMinutes: 120, horizonDays: 14, appointmentType: 'first_visit' };

const ctxWith = (extra: Record<string, unknown> = {}) =>
  makeContext({
    messages: [msg('m1', 'inbound', 'quero marcar uma avaliação')],
    tenant: { profile: { companyName: 'Clínica Sorriso', segment: 'clinic', persona: { name: 'Ana', tone: 'leve' }, businessHours: HOURS } },
    ...extra,
  });

const deps = (client: FakeAnthropic, api: FakeAgentApi, calendar?: CalendarProvider) => ({
  client,
  api,
  embedder: new FakeEmbedder(8),
  now: () => NOW,
  scheduling: { calendar: calendar ?? new InternalCalendar(api, api.context.tenant.id), settings: SETTINGS },
});

describe('free slots', () => {
  it('respects business hours, minimum notice, busy times and closed days', () => {
    const slots = computeSlots({
      businessHours: HOURS,
      timezone: TZ,
      from: NOW,
      to: new Date('2026-12-28T23:00:00Z'),
      durationMinutes: 30,
      busy: [{ start: new Date('2026-12-21T14:00:00Z'), end: new Date('2026-12-21T14:30:00Z') }],
      now: NOW,
      minNoticeMinutes: 120,
      limit: 30,
    });
    // 09:00 + 2h notice = 11:00 local; 11:00 is busy -> 11:30 local (14:30Z).
    expect(slots[0]!.start.toISOString()).toBe('2026-12-21T14:30:00.000Z');
    // Last slot of the day ends at 20:00 local.
    expect(slots.filter((s) => s.start.toISOString().startsWith('2026-12-21')).at(-1)!.end.toISOString()).toBe('2026-12-21T23:00:00.000Z');
    // Saturday 26/12 and Sunday 27/12 are closed.
    expect(slots.some((s) => ['2026-12-26', '2026-12-27'].some((d) => s.start.toISOString().startsWith(d)))).toBe(false);
  });

  it('filters by period', () => {
    const slots = computeSlots({ businessHours: HOURS, timezone: TZ, from: NOW, to: new Date('2026-12-23T00:00:00Z'), durationMinutes: 30, busy: [], now: NOW, minNoticeMinutes: 0, period: { fromHour: 12, toHour: 18 } });
    expect(slots.every((s) => s.start.getUTCHours() - 3 >= 12 && s.start.getUTCHours() - 3 < 18)).toBe(true);
  });
});

describe('scheduling in the conversation', () => {
  it('offers real slots, books only an offered code and records the AI appointment', async () => {
    const api = new FakeAgentApi(ctxWith());
    api.agenda.push({ id: 'busy', start: '2026-12-21T14:00:00Z', durationMinutes: 30, status: 'scheduled', contactId: 'other' });
    const client = new FakeAnthropic()
      .queueTurn(
        toolUseResponse([{ name: 'get_availability', input: {} }]),
        toolUseResponse([{ name: 'book_meeting', input: { slot: 'H9' } }, { name: 'book_meeting', input: { slot: 'H1' } }]),
        finalResponse({ messages: ['Pronto, marquei sua avaliação para segunda, 21/12 às 11:30.'] }),
      )
      .queueFast(approve());
    const res = await runTurn(deps(client, api), api.context);
    expect(res.status).toBe('replied');
    const afterAvailability = JSON.stringify(client.betaRequests[1]!.messages);
    expect(afterAvailability).toContain('H1: segunda, 21/12 às 11:30');
    const afterBook = JSON.stringify(client.betaRequests[2]!.messages);
    expect(afterBook).toContain('não veio de get_availability');
    expect(api.agenda.filter((a) => a.id !== 'busy')).toEqual([expect.objectContaining({ start: '2026-12-21T14:30:00.000Z', durationMinutes: 30, contactId: api.context.contact.id })]);
    expect(res.scheduling).toEqual({ askedAvailability: true, booked: true });
    // The tools are only offered when scheduling is on.
    expect(client.betaRequests[0]!.tools!.map((t) => (t as { name: string }).name)).toContain('book_meeting');
  });

  it('a slot taken meanwhile is reported to the model, never confirmed', async () => {
    const api = new FakeAgentApi(ctxWith());
    const cal = new InternalCalendar(api, api.context.tenant.id);
    cal.book = async () => Promise.reject(new SlotTakenError());
    const client = new FakeAnthropic()
      .queueTurn(toolUseResponse([{ name: 'get_availability', input: {} }]), toolUseResponse([{ name: 'book_meeting', input: { slot: 'H1' } }]), finalResponse({ messages: ['Esse horário acabou de sair. Tenho 12:00, pode ser?'] }))
      .queueFast(approve());
    const res = await runTurn(deps(client, api, cal), api.context);
    expect(JSON.stringify(client.betaRequests[2]!.messages)).toContain('acabou de ser ocupado');
    expect(res.scheduling!.booked).toBe(false);
  });

  it('reschedules, confirms and cancels only the contact own appointments', async () => {
    const appointments = [{ id: 'a1', start: '2026-12-22T13:00:00Z', durationMinutes: 30, status: 'scheduled' }];
    const api = new FakeAgentApi(ctxWith());
    api.context.appointments = appointments;
    api.agenda.push({ ...appointments[0]!, contactId: 'c' });
    const client = new FakeAnthropic()
      .queueTurn(
        toolUseResponse([{ name: 'cancel_meeting', input: { appointment_id: 'someone-else' } }, { name: 'confirm_attendance', input: { appointment_id: 'a1' } }]),
        toolUseResponse([{ name: 'get_availability', input: { from_date: '2026-12-23', period: 'manha' } }]),
        toolUseResponse([{ name: 'reschedule_meeting', input: { appointment_id: 'a1', slot: 'H1' } }]),
        finalResponse({ messages: ['Remarquei para quarta, 23/12 às 08:00.'] }),
      )
      .queueFast(approve());
    await runTurn(deps(client, api), api.context);
    expect(JSON.stringify(client.betaRequests[1]!.messages)).toContain('não é deste lead');
    expect(JSON.stringify(client.betaRequests[0]!.messages)).toContain('id a1: terça, 22/12 às 10:00');
    expect(api.agenda[0]).toMatchObject({ id: 'a1', start: '2026-12-23T11:00:00.000Z', status: 'confirmed' });
  });

  it('without a calendar the scheduling tools are not offered', async () => {
    const api = new FakeAgentApi(ctxWith());
    const client = new FakeAnthropic().queueTurn(finalResponse({ messages: ['Oi! Vou ver com o time os horários.'] })).queueFast(approve());
    await runTurn({ client, api, embedder: new FakeEmbedder(8), now: () => NOW }, api.context);
    expect(client.betaRequests[0]!.tools!.map((t) => (t as { name: string }).name)).not.toContain('book_meeting');
  });
});

describe('Google Calendar', () => {
  const setup = (crmRefuses = false) => {
    const api = new FakeAgentApi(ctxWith());
    api.calendarToken = async () => ({ accessToken: 'ya29.token', calendarId: 'clinic@group.calendar.google.com' });
    if (crmRefuses) api.createAppointment = async () => Promise.reject(new SlotTakenError());
    const calls: { method: string; url: string; body?: string; auth: string }[] = [];
    const fetchFn = async (url: string, init: RequestInit) => {
      calls.push({ method: init.method!, url, auth: (init.headers as Record<string, string>).authorization!, ...(init.body ? { body: String(init.body) } : {}) });
      if (url.endsWith('/freeBusy')) return Response.json({ calendars: { 'clinic@group.calendar.google.com': { busy: [{ start: '2026-12-21T14:00:00Z', end: '2026-12-21T15:00:00Z' }] } } });
      if (init.method === 'POST') return Response.json({ id: 'gev1' });
      return new Response(null, { status: 204 });
    };
    return { api, calls, cal: new GoogleCalendar(api, api.context.tenant.id, fetchFn) };
  };

  it('busy merges Google free/busy with the CRM agenda', async () => {
    const { api, cal } = setup();
    api.agenda.push({ id: 'x', start: '2026-12-21T16:00:00Z', durationMinutes: 30, status: 'scheduled', contactId: 'c' });
    const busy = await cal.busy(NOW, new Date('2026-12-22T00:00:00Z'));
    expect(busy.map((b) => b.start.toISOString()).sort()).toEqual(['2026-12-21T14:00:00.000Z', '2026-12-21T16:00:00.000Z']);
  });

  it('books in Google with a neutral title and links the event to the CRM appointment', async () => {
    const { api, calls, cal } = setup();
    await cal.book({ contactId: 'c', opportunityId: 'o', start: new Date('2026-12-22T13:00:00Z'), durationMinutes: 30, type: 'first_visit', title: 'Consulta - Clínica Sorriso' });
    const insert = calls.find((c) => c.method === 'POST' && c.url.includes('/events'))!;
    expect(JSON.parse(insert.body!)).toEqual({ summary: 'Consulta - Clínica Sorriso', start: { dateTime: '2026-12-22T13:00:00.000Z' }, end: { dateTime: '2026-12-22T13:30:00.000Z' } });
    expect(insert.auth).toBe('Bearer ya29.token');
    expect(api.agenda[0]).toMatchObject({ externalEventId: 'gev1' });
  });

  it('removes the Google event when the CRM refuses the slot', async () => {
    const { calls, cal } = setup(true);
    await expect(cal.book({ contactId: 'c', opportunityId: 'o', start: new Date('2026-12-22T13:00:00Z'), durationMinutes: 30, type: 't', title: 't' })).rejects.toBeInstanceOf(SlotTakenError);
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', url: expect.stringContaining('/events/gev1') });
  });

  it('a Google outage is never confirmed to the lead', async () => {
    const api = new FakeAgentApi(ctxWith());
    api.calendarToken = async () => null; // disconnected
    const client = new FakeAnthropic()
      .queueTurn(toolUseResponse([{ name: 'get_availability', input: {} }]), finalResponse({ messages: ['Vou confirmar os horários com o time e já te falo.'] }))
      .queueFast(approve());
    await runTurn(deps(client, api, new GoogleCalendar(api, api.context.tenant.id, async () => new Response(null, { status: 500 }))), api.context);
    expect(JSON.stringify(client.betaRequests[1]!.messages)).toContain('A agenda não respondeu');
  });
});

describe('reminders', () => {
  const r = { appointmentId: 'a1', tenantId: 't', conversationId: 'c', start: '2026-12-22T13:00:00Z', timezone: TZ, companyName: 'Clínica Sorriso' };
  it('24h asks for confirmation, 2h is a short heads-up', () => {
    expect(reminderText({ ...r, kind: '24h' })).toBe('Oi! Passando para lembrar da sua consulta na Clínica Sorriso: terça, 22/12 às 10:00. Você confirma presença? Se precisar remarcar, é só me dizer.');
    expect(reminderText({ ...r, kind: '2h' })).toBe('Oi! Sua consulta na Clínica Sorriso é hoje às 10:00. Te esperamos! Se tiver algum imprevisto, me avise por aqui.');
  });
  it('are sent once per appointment and kind, even when scans overlap', async () => {
    const api = new FakeAgentApi();
    api.reminders = [{ ...r, kind: '24h' }];
    await processReminders(api, NOW, NOW);
    const again = await processReminders(api, NOW, NOW);
    expect(api.remindersSent).toHaveLength(1);
    expect(api.remindersSent[0]!.dedupeKey).toBe('reminder__a1__24h');
    expect(again.sent).toBe(0);
  });
});

describe('follow-ups', () => {
  const job = { tenantId: 't', conversationId: 'c', opportunityId: 'o', afterMessageId: 'ai_last', attemptNumber: 1 as const, reason: 'abandoned_scheduling' as const };
  const fdeps = (api: FakeAgentApi, client = new FakeAnthropic(), at = NOW) => ({ client, api, fastModel: 'claude-haiku-5-5', now: () => at });
  const withLast = (api: FakeAgentApi, direction: 'inbound' | 'outbound' = 'outbound', id = 'ai_last') => {
    api.followupCtx = { ...api.followupCtx, lastMessage: { id, direction, createdAt: NOW.toISOString() } };
    return api;
  };

  it('plans abandoned scheduling after availability without booking, stalled otherwise, nothing after a booking or handoff', () => {
    const base = { tenantId: 't', conversationId: 'c', opportunityId: 'o', lastMessageId: 'm', status: 'replied' };
    expect(planFollowup({ ...base, scheduling: { askedAvailability: true, booked: false } })).toMatchObject({ job: { reason: 'abandoned_scheduling' }, delayMs: 3 * 3_600_000 });
    expect(planFollowup(base)).toMatchObject({ job: { reason: 'stalled', attemptNumber: 1 }, delayMs: 24 * 3_600_000 });
    expect(planFollowup({ ...base, scheduling: { askedAvailability: true, booked: true } })).toBeNull();
    expect(planFollowup({ ...base, status: 'handoff' })).toBeNull();
  });

  it('sends the model text and plans the second attempt', async () => {
    const api = withLast(new FakeAgentApi(ctxWith()));
    const client = new FakeAnthropic().queueFast(jsonResponse({ message: 'Oi! Quer que eu veja os horários de novo para a avaliação?' }));
    const out = await processFollowup(fdeps(api, client), job);
    expect(api.followups[0]).toMatchObject({ attemptNumber: 1, reason: 'abandoned_scheduling', text: 'Oi! Quer que eu veja os horários de novo para a avaliação?' });
    expect(out).toMatchObject({ status: 'sent', next: { attemptNumber: 2, afterMessageId: 'fu_msg_1' } });
  });

  it('a text with clinical advice or price falls back to the fixed one', async () => {
    const api = withLast(new FakeAgentApi(ctxWith()));
    const client = new FakeAnthropic().queueFast(jsonResponse({ message: 'Oi! Enquanto isso, tome um ibuprofeno de 8 em 8 horas.' }));
    await processFollowup(fdeps(api, client), job);
    expect(api.followups[0]!.text).toBe(FOLLOWUP_FALLBACK.abandoned_scheduling);
  });

  it('skips when the lead answered, the conversation moved on or an appointment exists', async () => {
    expect(await processFollowup(fdeps(withLast(new FakeAgentApi(), 'inbound', 'lead_new')), job)).toEqual({ status: 'skipped', reason: 'lead_replied' });
    expect(await processFollowup(fdeps(withLast(new FakeAgentApi(), 'outbound', 'other')), job)).toEqual({ status: 'skipped', reason: 'conversation_moved' });
    const booked = withLast(new FakeAgentApi());
    booked.followupCtx.upcomingAppointment = true;
    expect(await processFollowup(fdeps(booked), job)).toEqual({ status: 'skipped', reason: 'has_appointment' });
  });

  it('follows the rules: opt-out, human, max 2 in 72h, 08-20h (rescheduled), API refusal', async () => {
    const optOut = withLast(new FakeAgentApi());
    optOut.followupCtx.optedOut = true;
    expect(await processFollowup(fdeps(optOut), job)).toEqual({ status: 'skipped', reason: 'opted_out' });
    const human = withLast(new FakeAgentApi());
    human.followupCtx.conversationStatus = 'human';
    expect(await processFollowup(fdeps(human), job)).toEqual({ status: 'skipped', reason: 'human_owned' });
    const max = withLast(new FakeAgentApi());
    max.followupCtx.otherFollowupTimes = ['2026-12-20T13:00:00Z', '2026-12-21T11:00:00Z'];
    expect(await processFollowup(fdeps(max), job)).toEqual({ status: 'skipped', reason: 'max_attempts_reached' });
    const night = await processFollowup(fdeps(withLast(new FakeAgentApi()), new FakeAnthropic(), new Date('2026-12-22T01:30:00Z')), job);
    expect(night).toEqual({ status: 'reschedule', at: new Date('2026-12-22T11:00:00Z') });
    const refused = withLast(new FakeAgentApi(ctxWith()));
    refused.followupRefusal = 'max_attempts_reached';
    expect(await processFollowup(fdeps(refused, new FakeAnthropic().queueFast(jsonResponse({ message: 'Oi! Seguimos?' }))), job)).toEqual({ status: 'skipped', reason: 'max_attempts_reached' });
  });
});

describe('Langfuse traces', () => {
  it('carry metadata only, never the lead text, the replies or the reasoning', async () => {
    const bodies: string[] = [];
    const tracer = new LangfuseTracer({ publicKey: 'pk', secretKey: 'sk', host: 'https://lf.example', fetch: async (_u, init) => (bodies.push(String(init.body)), new Response('{}', { status: 207 })) });
    const api = new FakeAgentApi(makeContext({ messages: [msg('m1', 'inbound', 'meu CPF é 123.456.789-00, quero agendar')] }));
    const client = new FakeAnthropic().queueTurn(finalResponse({ messages: ['Oi! Me conta qual dia fica melhor.'] }, { thinking: 'raciocínio secreto' })).queueFast(approve());
    await processTurn({ client, api, embedder: new FakeEmbedder(8), tracer }, { tenantId: api.context.tenant.id, conversationId: api.context.conversation.id, waMessageId: 'wa_m1' });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toMatch(/CPF|123\.456|qual dia|raciocínio/);
    const batch = JSON.parse(bodies[0]!).batch;
    expect(batch.map((e: { type: string }) => e.type)).toEqual(['trace-create', 'generation-create']);
    expect(batch[0].body).toMatchObject({ name: 'agent.turn', sessionId: api.context.conversation.id, metadata: { status: 'replied', reviewerVerdict: 'approved' } });
  });

  it('a Langfuse failure never fails the turn', async () => {
    const tracer = { turn: async () => Promise.reject(new Error('down')) };
    const api = new FakeAgentApi(makeContext({ messages: [msg('m1', 'inbound', 'oi')] }));
    const client = new FakeAnthropic().queueTurn(finalResponse({ messages: ['Oi! Tudo bem?'] })).queueFast(approve());
    const out = await processTurn({ client, api, embedder: new FakeEmbedder(8), tracer }, { tenantId: api.context.tenant.id, conversationId: api.context.conversation.id, waMessageId: 'wa_m1' });
    expect(out.status).toBe('replied');
  });
});

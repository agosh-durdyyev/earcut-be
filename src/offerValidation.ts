import { UserError } from './store.js';
export function validateOfferTerms(deadline?: string, amount?: number | null, current = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Bucharest', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())) {
  if (deadline) {
    const date = new Date(`${deadline}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(deadline) || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== deadline || deadline < current) throw new UserError('Choose today or a future deadline.');
  }
  if (amount != null && (!Number.isFinite(amount) || amount <= 0 || amount > 10_000_000 || Math.abs(amount * 100 - Math.round(amount * 100)) > 0.000001)) throw new UserError('Enter a positive budget with up to two decimal places (maximum 10,000,000).');
}

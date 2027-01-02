const timestamp = value => typeof value === 'number' ? value : Date.parse(value);
const minutes = milliseconds => Math.floor(Math.max(0, milliseconds) / 60_000);
export const elapsed = (start, now, milliseconds = now - timestamp(start)) =>
  `начало ${new Date(start).toISOString()}, прошло ${minutes(milliseconds)} мин`;

const reviewRound = ({ round, limit }) => (round && limit ? `, круг ${round} из ${limit}` : '');

export function helperTiming({ now = Date.now(), seconds, stallSeconds, start, round, limit }) {
  const known = Number.isFinite(timestamp(start));
  const context = elapsed(known ? start : now, now);
  const budget = Number.isFinite(stallSeconds)
    ? `уведомление о тишине ${stallSeconds} с`
    : `срок ${seconds} с`;
  return `Сроки помощника · начало ${new Date(now).toISOString()}, ${budget}. ` +
    `С начала дела · ${context}, попытки нет${reviewRound({ round, limit })}` +
    (known ? '' : ' (начало дела не передано, отсчёт от начала помощника)');
}

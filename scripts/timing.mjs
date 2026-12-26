export const ROUND_LIMIT = 2;
export const RECHECK_ROUND = ROUND_LIMIT + 1;
export const roundLimit = risk => risk === 'risky' || risk === 'riskyCritical' ? ROUND_LIMIT : 1;

export const timestamp = value => typeof value === 'number' ? value : Date.parse(value);
export const minutes = milliseconds => Math.floor(Math.max(0, milliseconds) / 60_000);
export const elapsed = (start, now, milliseconds = now - timestamp(start)) =>
  `начало ${new Date(start).toISOString()}, прошло ${minutes(milliseconds)} мин`;

const reviewRound = ({ round, limit, spent }) => {
  if (Number.isInteger(spent) && spent > 0 && limit) {
    if (spent >= RECHECK_ROUND) return `, круги ревью исчерпаны (потрачено ${spent} из ${ROUND_LIMIT} + 1)`;
    if (spent < limit) return `, круг ${spent + 1} из ${limit} (потрачено ${spent})`;
    if (spent === ROUND_LIMIT) return `, круг ${RECHECK_ROUND} (повторная проверка, потрачено ${spent} из ${limit})`;
    return `, потрачено кругов ревью: ${spent} из ${limit} (потолок ${RECHECK_ROUND})`;
  }
  return round && limit ? `, круг ${round} из ${limit}` : '';
};
const attempt = ({ counted, cap }) => `попытка ${Math.max(1, counted)} из ${cap}`;

export function workerTiming(delivery, now = Date.now()) {
  const clock = Number.isFinite(timestamp(delivery.start)) ? elapsed(delivery.start, now) : 'начало попытки неизвестно';
  return `Сроки попытки · ${clock}, ${attempt(delivery)}${reviewRound(delivery)}`;
}

export function helperTiming({ now = Date.now(), seconds, stallSeconds, start, delivery, round, limit }) {
  const known = Number.isFinite(timestamp(delivery?.start ?? start));
  const context = elapsed(known ? delivery?.start ?? start : now, now);
  const budget = Number.isFinite(stallSeconds)
    ? `уведомление о тишине ${stallSeconds} с`
    : `срок ${seconds} с`;
  return `Сроки помощника · начало ${new Date(now).toISOString()}, ${budget}. ` +
    (delivery ? `С начала попытки · ${context}, ${attempt(delivery)}${reviewRound(delivery)}`
      : `С начала дела · ${context}, попытки нет${reviewRound({ round, limit })}`) +
    (known ? '' : ' (начало дела не передано, отсчёт от начала помощника)');
}

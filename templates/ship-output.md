# Итог Ship

Отчёт строится прямо из PR (`scripts/ship-pr.mjs report --repo <R> --pr <N> --issue <KEY>`) без ручного сертификата и повторной записи в Linear:

```text
<1-2 строки: что сделано и статус PR>
PR: [#<номер>](<url>)
Задача: `<ключ>` - <статус>
Head SHA: <sha>

Проверки: <строка Ship по последним событиям HEAD>
Статус ревью:
- Preflight: <ready/not run/requested review>
- Слияние: <состояние хоста>; нерешённых обсуждений: <число>; комментариев ботов: <число>
- Bug/perf proof: <not applicable or original symptom/baseline + fix proof + regression proof/gap>

Проверено:
- <целевые и CI проверки>.
Не проверено:
- <ручное, браузер, прод, мобильный, выкладка или «ничего известного»>.

Next: <mono:deploy | needs-human | blocked>
```

Вердикты по `templates/ship-status-ux.md`.

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { definePluginApp, useRpc } from "@get-bb/plugin-sdk/app";
import type { TokenCostReport, TokenCostRpcContract } from "./contract";
import "./dashboard.css";

type Usage = TokenCostReport["usage"];
type Estimate = TokenCostReport["estimate"];
type UsdRange = Pick<Estimate["totals"], "low_usd" | "high_usd">;
type ModelRow = Estimate["by_model"][number];
type Period = 7 | 30 | 90 | "custom";
type Snapshot = { days: number; report: TokenCostReport };

const defaultDays = 30;
const periods = [
  { value: 7, label: "7 дней" },
  { value: 30, label: "30 дней" },
  { value: 90, label: "90 дней" },
  { value: "custom", label: "Свой срок" },
] as const;

const count = new Intl.NumberFormat("ru-RU");
const percent = new Intl.NumberFormat("ru-RU", { style: "percent", maximumFractionDigits: 1 });
const dollars = new Intl.NumberFormat("ru-RU", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const smallDollars = new Intl.NumberFormat("ru-RU", { maximumSignificantDigits: 3 });
const daysPlural = new Intl.PluralRules("ru-RU");
const dateTime = new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeStyle: "medium" });

function dayCount(days: number) {
  const plural = daysPlural.select(days);
  return `${days} ${plural === "one" ? "день" : plural === "few" ? "дня" : "дней"}`;
}

function formatUsd({ low_usd, high_usd }: UsdRange) {
  const format = (value: number) => value > 0 && value < 0.01 ? smallDollars.format(value) : dollars.format(value);
  const low = format(low_usd);
  const high = format(high_usd);
  return low === high ? `${low} $` : `${low} - ${high} $`;
}

const providerNames = new Map([
  ["bb", "BB"],
  ["codex", "Codex"],
  ["claude", "Claude Code"],
  ["claude-code", "Claude Code"],
  ["litellm-codex", "LiteLLM / Codex"],
  ["litellm-claude-code", "LiteLLM / Claude Code"],
]);

function providerName(id: string) {
  return providerNames.get(id) ?? id;
}

function modelName(id: string) {
  switch (id) {
    case "<unknown>": return "Модель неизвестна";
    case "<mixed_or_unknown_models>": return "Несколько моделей или модель неизвестна";
    default: return id;
  }
}

function coverageWarnings(usage: Usage) {
  const warnings = new Set([...(usage.warnings ?? []), ...(usage.coverage?.warnings ?? [])]);
  for (const [id, source] of Object.entries(usage.coverage?.sources ?? {})) {
    const name = providerName(id);
    if (source.status === "unavailable") warnings.add(`Источник ${name} недоступен.`);
    else if (source.status === "partial") warnings.add(`Источник ${name} прочитан частично.`);
    else if (source.status !== "ok") warnings.add(`${name}. Статус источника: ${source.status}.`);
    if (source.zstd_unavailable) warnings.add(`${name}. Архивов, для чтения которых нужен zstd: ${count.format(source.zstd_unavailable)}.`);
    if (source.zstd_failed_archives) warnings.add(`${name}. Архивов с ошибкой чтения: ${count.format(source.zstd_failed_archives)}.`);
  }
  for (const [id, coverage] of Object.entries(usage.coverage?.bb_providers ?? {})) {
    if (coverage.session_ids_without_usage_records) {
      warnings.add(`${providerName(id)}. Сессий BB без записей о токенах: ${count.format(coverage.session_ids_without_usage_records)}.`);
    }
  }
  return [...warnings];
}

function requestError(cause: unknown) {
  const code = cause && typeof cause === "object" && "code" in cause ? cause.code : null;
  switch (code) {
    case "python_missing": return "Для чтения журналов на сервере BB нужен Python 3.10 или новее.";
    case "scan_timeout": return "Сбор данных занял слишком много времени. Укажите более короткий период.";
    case "scan_failed": return "Сервер BB не смог прочитать локальные журналы.";
    case "transport_error": return "Соединение с сервером BB прервалось. Повторите запрос.";
    default: return cause instanceof Error && cause.message ? cause.message : "Повторите запрос.";
  }
}

const tokenKinds = [
  { field: "uncached_input_tokens", label: "Вход без кэша", color: "input" },
  { field: "cache_read_input_tokens", label: "Чтение кэша", color: "read" },
  { field: "cache_write_input_tokens", label: "Запись в кэш", color: "write" },
  { field: "output_tokens", label: "Выход", color: "output" },
] as const;

function TokenDistribution({ tokens }: { tokens: Usage["observed_totals"] }) {
  return (
    <section className="bb-token-cost__distribution">
      <h2>Состав токенов</h2>
      <div className="bb-token-cost__token-bar" aria-hidden="true">
        {tokenKinds.map(({ field, color }) => tokens[field] > 0 && (
          <span key={field} className={`bb-token-cost__tone--${color}`} style={{ flexGrow: tokens[field] / tokens.total_tokens }} />
        ))}
      </div>
      <dl className="bb-token-cost__legend">
        {tokenKinds.map(({ field, label, color }) => (
          <div key={field}>
            <dt><span className={`bb-token-cost__tone--${color}`} aria-hidden="true" />{label}</dt>
            <dd>{count.format(tokens[field])}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function Breakdown({ estimate }: { estimate: Estimate }) {
  const groups = new Map<string, { rows: ModelRow[]; tokens: number; cost: UsdRange; priced: number }>();
  for (const row of estimate.by_model) {
    let group = groups.get(row.provider);
    if (!group) {
      group = { rows: [], tokens: 0, cost: { low_usd: 0, high_usd: 0 }, priced: 0 };
      groups.set(row.provider, group);
    }
    group.rows.push(row);
    group.tokens += row.total_tokens;
    if (row.cost) {
      group.priced += row.total_tokens;
      group.cost.low_usd += row.cost.low_usd;
      group.cost.high_usd += row.cost.high_usd;
    }
  }
  const providers = [...groups].sort((a, b) => b[1].tokens - a[1].tokens || a[0].localeCompare(b[0]));
  const observedTotal = estimate.observed_totals.total_tokens;
  const unattributed = estimate.unattributed_tokens.total_tokens;
  const heading = useId();
  return (
    <section className="bb-token-cost__breakdown">
      <header><h2 id={heading}>Провайдеры и модели</h2><p>Доля всех токенов и оценка по доступным тарифам</p></header>
      <table aria-labelledby={heading}>
        <thead><tr><th scope="col">Провайдер / модель</th><th scope="col">Токены</th><th scope="col">Оценка, USD</th></tr></thead>
        {providers.map(([provider, group]) => {
          const share = observedTotal > 0 ? group.tokens / observedTotal : 0;
          return (
            <tbody key={provider}>
              <tr className="bb-token-cost__provider">
                <th scope="rowgroup">
                  {providerName(provider)}
                  <span className="bb-token-cost__share">
                    <span className="bb-token-cost__share-track" aria-hidden="true"><span style={{ width: `${share * 100}%` }} /></span>
                    {percent.format(share)}
                  </span>
                </th>
                <td>{count.format(group.tokens)}</td>
                <td>{group.priced > 0 ? formatUsd(group.cost) : <span className="bb-token-cost__unpriced">Без оценки</span>}
                  {group.priced > 0 && group.priced < group.tokens && <small>Частичная оценка</small>}
                </td>
              </tr>
              {group.rows.sort((a, b) => b.total_tokens - a.total_tokens || a.model.localeCompare(b.model)).map((row) => (
                <tr className="bb-token-cost__model" key={row.model}>
                  <th scope="row">
                    {modelName(row.model)}
                    {row.api_model && row.api_model !== row.model && <small>Тариф {row.api_model}</small>}
                  </th>
                  <td>{count.format(row.total_tokens)}</td>
                  <td>{row.cost ? formatUsd(row.cost) : (
                    <>
                      <span className="bb-token-cost__unpriced">Без оценки</span>
                      <small>{row.unpriced_reason === "no_public_cache_read_rate" ? "Нет тарифа на чтение кэша" : "Нет открытого тарифа"}</small>
                    </>
                  )}</td>
                </tr>
              ))}
            </tbody>
          );
        })}
        {unattributed > 0 && (
          <tbody><tr>
            <th scope="row">Без привязки к модели</th>
            <td>{count.format(unattributed)}</td>
            <td><span className="bb-token-cost__unpriced">Без оценки</span></td>
          </tr></tbody>
        )}
      </table>
    </section>
  );
}

function PricingDetails({ estimate }: { estimate: Estimate }) {
  const date = estimate.pricing_as_of.split("-").reverse().join(".");
  return (
    <details className="bb-token-cost__pricing">
      <summary>Тарифы на <time dateTime={estimate.pricing_as_of}>{date}</time> <span>· версия {estimate.pricing_version}</span></summary>
      <p>Расчет использует стандартные тарифы API в USD и фактические чтения кэша. Диапазон учитывает сценарии с неизвестным размером контекста или сроком хранения записей в кэше. Подписки, комиссии шлюзов и другие сборы остаются за пределами оценки.</p>
      <ul>
        {estimate.source_urls.filter((url) => url.startsWith("https://")).map((url) => (
          <li key={url}><a href={url} target="_blank" rel="noreferrer">{url.slice("https://".length)}</a></li>
        ))}
      </ul>
    </details>
  );
}

function PeriodTime({ value }: { value: string }) {
  const milliseconds = Date.parse(value);
  return <time dateTime={value} title={value}>{Number.isFinite(milliseconds) ? dateTime.format(milliseconds) : value}</time>;
}

function Report({ snapshot }: { snapshot: Snapshot }) {
  const { usage, estimate } = snapshot.report;
  const tokens = usage.observed_totals;
  const input = tokens.uncached_input_tokens + tokens.cache_read_input_tokens + tokens.cache_write_input_tokens;
  const priced = estimate.priced_tokens.total_tokens > 0;
  const unpriced = estimate.unpriced_tokens.total_tokens;
  const knownPremium = formatUsd(estimate.totals.known_long_context_premium_usd);
  const possiblePremium = formatUsd(estimate.totals.long_context_premium_usd);
  const warnings = coverageWarnings(usage);

  return (
    <div className="bb-token-cost__report">
      <dl className="bb-token-cost__window">
        <div><dt>Период отчета</dt><dd>{dayCount(snapshot.days)} <span>· {dateTime.resolvedOptions().timeZone}</span></dd></div>
        <div><dt>Начало включительно</dt><dd><PeriodTime value={usage.window.start_inclusive} /></dd></div>
        <div><dt>Конец без включения</dt><dd><PeriodTime value={usage.window.end_exclusive} /></dd></div>
      </dl>
      <dl className="bb-token-cost__metrics">
        <div className="bb-token-cost__metric bb-token-cost__metric--cost">
          <dt>Оценка по тарифам API, USD</dt>
          <dd className="bb-token-cost__value">{priced ? formatUsd(estimate.totals) : "Без оценки"}</dd>
          <dd className="bb-token-cost__metric-note">
            {unpriced > 0 ? `Токенов без оценки: ${count.format(unpriced)}` : priced ? "По стандартным тарифам за найденные токены" : "За этот период токены не найдены"}
          </dd>
          {priced && (
            <dd className="bb-token-cost__premium">
              Доплата за известный длинный контекст включена <strong>{knownPremium}</strong>
              {possiblePremium !== knownPremium && <small>С учетом неопределенного контекста: {possiblePremium}</small>}
            </dd>
          )}
        </div>
        <div className="bb-token-cost__metric">
          <dt>Найдено токенов</dt>
          <dd className="bb-token-cost__value">{count.format(tokens.total_tokens)}</dd>
          <dd className="bb-token-cost__metric-note">Вход и выход по локальным записям</dd>
        </div>
        <div className="bb-token-cost__metric">
          <dt>Доля чтения из кэша</dt>
          <dd className="bb-token-cost__value">{input > 0 ? percent.format(tokens.cache_read_input_tokens / input) : "Нет входа"}</dd>
          <dd className="bb-token-cost__metric-note">{count.format(tokens.cache_read_input_tokens)} из {count.format(input)} входных токенов</dd>
        </div>
      </dl>
      {warnings.length > 0 && (
        <details className="bb-token-cost__coverage" open>
          <summary>Неполные данные ({count.format(warnings.length)})</summary>
          <ul>{warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
        </details>
      )}
      {tokens.total_tokens > 0 ? (
        <>
          <TokenDistribution tokens={tokens} />
          <Breakdown estimate={estimate} />
        </>
      ) : (
        <section className="bb-token-cost__empty">
          <h2>Записи о токенах за этот период отсутствуют</h2>
          <p>Выберите другой период или обновите отчет после появления новых записей.</p>
        </section>
      )}
      <PricingDetails estimate={estimate} />
    </div>
  );
}

function Dashboard() {
  const rpc = useRpc<TokenCostRpcContract>();
  const [period, setPeriod] = useState<Period>(defaultDays);
  const [customDays, setCustomDays] = useState(String(defaultDays));
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [loadingDays, setLoadingDays] = useState<number | null>(defaultDays);
  const [error, setError] = useState<{ days: number; message: string } | null>(null);
  const inFlight = useRef(false);
  const didLoad = useRef(false);
  const radioName = useId();
  const days = period === "custom" ? Number(customDays) : period;

  const load = useCallback(async (requestedDays: number) => {
    if (inFlight.current || !Number.isInteger(requestedDays) || requestedDays < 1 || requestedDays > 366) return;
    inFlight.current = true;
    setLoadingDays(requestedDays);
    setError(null);
    try {
      const report = await rpc.call("report", { days: requestedDays });
      if (report.schemaVersion !== 1) throw new Error("Версия отчета не поддерживается.");
      setSnapshot({ days: requestedDays, report });
    } catch (cause) {
      setError({ days: requestedDays, message: requestError(cause) });
    } finally {
      inFlight.current = false;
      setLoadingDays(null);
    }
  }, [rpc]);

  useEffect(() => {
    if (didLoad.current) return;
    didLoad.current = true;
    void load(defaultDays);
  }, [load]);

  const buttonText = loadingDays !== null ? "Сбор данных…" : snapshot?.days === days ? "Обновить" : "Построить отчет";

  return (
    <div className="bb-token-cost" lang="ru">
      <div className="bb-token-cost__page">
        <header className="bb-token-cost__intro">
          <h1>Расход токенов</h1>
          <p>Локальные журналы Codex и Claude Code и сохраненные события на сервере BB</p>
        </header>
        <form className="bb-token-cost__filters" onSubmit={(event) => {
          event.preventDefault();
          void load(days);
        }}>
          <fieldset disabled={loadingDays !== null}>
            <legend>Период</legend>
            <div className="bb-token-cost__choices">
              {periods.map(({ value, label }) => (
                <label key={value}>
                  <input type="radio" name={radioName} checked={period === value} onChange={() => setPeriod(value)} />
                  <span>{label}</span>
                </label>
              ))}
            </div>
            {period === "custom" && (
              <label className="bb-token-cost__custom">
                <input type="number" inputMode="numeric" min={1} max={366} step={1} required value={customDays} onChange={(event) => setCustomDays(event.currentTarget.value)} />
                <span>Дней (от 1 до 366)</span>
              </label>
            )}
          </fieldset>
          <button type="submit" aria-disabled={loadingDays !== null}>{buttonText}</button>
        </form>
        <p className={loadingDays !== null ? "bb-token-cost__loading" : "bb-token-cost__sr-only"} role="status">
          {loadingDays !== null ? `Читаем локальные журналы за ${dayCount(loadingDays)}.` : snapshot && !error ? `Отчет за ${dayCount(snapshot.days)} готов.` : ""}
        </p>
        {error && (
          <div className="bb-token-cost__error" role="alert">
            <strong>Не удалось построить отчет за {dayCount(error.days)}</strong>
            <p>{error.message}{snapshot && " Ниже показан предыдущий отчет."}</p>
          </div>
        )}
        <div aria-busy={loadingDays !== null}>
          {snapshot && <Report snapshot={snapshot} />}
        </div>
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "dashboard",
    title: "Token Cost",
    icon: "token-cost/cash-stack",
    path: "token-cost",
    component: Dashboard,
  });
});

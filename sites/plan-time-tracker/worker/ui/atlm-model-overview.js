export const atlmModelOverviewHtml = `
<article class="panel atlm-model-overview" id="atlm-model-overview" aria-labelledby="atlm-model-overview-heading">
  <header class="model-heading">
    <h2 id="atlm-model-overview-heading" tabindex="-1">Модель прогноза по этапам</h2>
    <div id="atlm-model-revision" class="model-heading-status"></div>
  </header>
  <noscript>Для загрузки сведений о модели требуется JavaScript</noscript>
  <p id="atlm-model-live" role="status"></p>
  <div id="atlm-model-notice" class="model-notice" hidden></div>
  <div id="atlm-model-current"></div>
  <div class="model-section model-report-layout" id="atlm-model-quality" hidden>
    <section id="atlm-model-methods" aria-labelledby="atlm-model-methods-heading" hidden>
      <h3 id="atlm-model-methods-heading">Методы модели</h3>
      <ul class="model-methods" id="atlm-model-method-list"></ul>
    </section>
    <section class="model-evaluation" aria-labelledby="atlm-model-quality-heading">
      <div class="model-evaluation-header">
        <h3 id="atlm-model-quality-heading" tabindex="-1">Точность на новых планах</h3>
        <button id="atlm-model-current-report" type="button" hidden>Вернуться к активной ревизии</button>
      </div>
      <div id="atlm-model-report" aria-live="polite"></div>
    </section>
  </div>
  <details id="atlm-model-history" class="model-divider" hidden>
    <summary>История ревизий</summary>
    <div id="atlm-model-history-list"></div>
    <div id="atlm-model-history-notice" class="model-notice" role="status" hidden></div>
    <button id="atlm-model-more-revisions" type="button" hidden>Показать ещё ревизии</button>
  </details>
</article>`;

export const atlmModelOverviewScript = String.raw`
(() => {
  const panel = document.querySelector('#atlm-model-overview');
  if (!panel) return;
  const get = (suffix) => panel.querySelector('#atlm-model-' + suffix);
  const registryUrl = '/api/tracker/model-revisions';
  const engines = [['OLS', 'OLS'], ['RIDGE', 'Ridge'], ['BAYESIAN', 'Bayesian']];
  const millisecondsPerMinute = 60_000;
  const numbers = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });
  const plurals = new Intl.PluralRules('ru-RU');
  const errors = {
    INSUFFICIENT_DATA: 'Недостаточно этапов для обучения',
    RANK_DEFICIENT: 'Недостаточно независимых признаков для обучения',
  };
  let timeZone = 'Asia/Omsk';
  let overview, pageRequest, detailRequest, nextCursor;
  let viewing = false;
  let stale = false;
  let selectedId = null;
  let detail = null;
  let models = [];

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== null) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function button(text, action) {
    const node = element('button', text);
    node.type = 'button';
    node.addEventListener('click', action);
    return node;
  }

  function format(value) {
    return Number.isFinite(value) ? numbers.format(value) : '—';
  }

  function cohort(steps, plans) {
    if (!Number.isSafeInteger(steps) || !Number.isSafeInteger(plans)) return '—';
    const stepNoun = { one: 'этап', few: 'этапа', many: 'этапов' }[plurals.select(steps)];
    return format(steps) + ' ' + stepNoun + ' из ' + format(plans) +
      (plurals.select(plans) === 'one' ? ' плана' : ' планов');
  }

  function date(timestamp) {
    if (!Number.isFinite(timestamp)) return element('span', '—');
    const value = new Date(timestamp);
    const node = element('time', value.toLocaleString('ru-RU', {
      dateStyle: 'medium', timeStyle: 'short', timeZone,
    }));
    node.dateTime = value.toISOString();
    return node;
  }

  function fact(label, value) {
    const node = element('div', null, 'model-fact');
    const text = element('dd', null, 'model-number');
    text.append(value);
    node.append(element('dt', label, 'model-label'), text);
    return node;
  }

  function notice(node, message, retry) {
    node.replaceChildren(element('p', message));
    if (retry) node.append(button('Повторить загрузку', retry));
    node.hidden = false;
  }

  async function read(args, signal) {
    const response = await fetch(registryUrl + '?' + new URLSearchParams(args), { signal, cache: 'no-store' });
    if (!response.ok) throw new Error('Model registry request failed');
    return response.json();
  }

  function renderCurrent() {
    const current = get('current');
    const revision = get('revision');
    const active = overview.activeRevision;
    current.replaceChildren();
    revision.replaceChildren();
    if (!active) {
      current.append(element('p', 'Модель прогноза по этапам пока не назначена.'));
      return;
    }
    const serving = !stale && overview.servingModelRevisionId === active.modelRevisionId;
    revision.append(
      element('h3', 'Ревизия ' + active.revision),
      element('span', serving ? 'Выдаёт прогнозы' : stale ? 'Статус не подтверждён' : 'Недоступна',
        serving ? 'model-status model-status-active' : 'model-status model-status-invalid'),
    );
    if (serving && overview.sourceProblem === 'MODEL_SOURCES_CHANGED') {
      current.append(element('p', 'Источники обучения изменились. Модель продолжает выдавать прогнозы.'));
    } else if (!serving && !stale) {
      current.append(element('p', 'Не удалось подтвердить доступность модели для новых прогнозов.'));
    }
    const facts = element('dl', null, 'model-summary');
    facts.append(
      fact('Обучающая выборка', cohort(active.stepCount, active.planCount)),
      fact('Основной метод', engines.find(([id]) => id === active.pointEngine)?.[1] ?? '—'),
      fact('Регистрация', date(active.created_at)),
      fact('Активация', date(active.activatedAt)),
    );
    current.append(facts);
  }

  function renderMethods(evaluation, pointEngine) {
    const list = get('method-list');
    list.replaceChildren();
    for (const [id, label] of engines) {
      const fit = evaluation?.engineFits?.[id];
      if (!fit) continue;
      const row = element('li', null);
      const status = fit.status === 'AVAILABLE' ? 'Обучен' : errors[fit.reason] ?? 'Недоступен';
      row.append(
        element('strong', label + (id === pointEngine ? ' · основной' : '')),
        element('span', status),
      );
      list.append(row);
    }
    get('methods').hidden = !list.childElementCount;
  }

  function renderEvaluation(report, evaluation) {
    if (!Number.isSafeInteger(evaluation?.fitSteps) || !Number.isSafeInteger(evaluation?.controlSteps)) {
      report.append(element('p', 'В отчёте этой ревизии нет результатов хронологической проверки.'));
      return;
    }

    const cohorts = element('dl', null, 'model-report-facts');
    cohorts.append(
      fact('Обучение для проверки', cohort(evaluation.fitSteps, evaluation.fitPlans)),
      fact('Контрольная выборка', cohort(evaluation.controlSteps, evaluation.controlPlans)),
    );
    if (Number.isFinite(evaluation.cutoff)) cohorts.append(fact('Начало контроля', date(evaluation.cutoff)));
    if (evaluation.controlSteps === 0) {
      report.append(element('p', 'В контрольной выборке нет этапов. Ошибка прогноза не измерена.', 'model-explanation'), cohorts);
      return;
    }
    if (evaluation.fitSteps === 0) {
      report.append(
        element('p', 'К началу контрольного периода не было доступных этапов для обучения проверочной модели. Сравнить прогнозы с фактом не удалось.', 'model-explanation'),
        cohorts,
      );
      return;
    }
    report.append(cohorts);
    const grid = element('div', null, 'atlm-engine-grid');
    for (const [id, label] of engines) {
      const metric = evaluation.metrics?.[id];
      if (!(metric?.count > 0)) continue;
      const row = element('div', null, 'model-score');
      const facts = element('dl', null, 'model-report-facts');
      if (Number.isFinite(metric.wape)) facts.append(fact('WAPE', format(metric.wape) + ' %'));
      if (Number.isFinite(metric.maeMs)) {
        facts.append(fact('Средняя абсолютная ошибка', format(metric.maeMs / millisecondsPerMinute) + ' мин'));
      }
      facts.append(fact('Проверено этапов', format(metric.count)));
      row.append(element('h4', label), facts);
      grid.append(row);
    }
    report.append(grid.childElementCount ? grid :
      element('p', 'Ни один метод не выдал прогнозы для контрольных этапов.'));
  }

  function renderCalibration(report, evaluation) {
    const calibration = evaluation?.calibration;
    const section = element('div', null, 'model-calibration');
    section.append(element('h4', 'Интервал прогноза'));
    if (calibration?.status === 'AVAILABLE') {
      const facts = element('dl', null, 'model-report-facts');
      facts.append(fact('Калибровка', cohort(calibration.steps, calibration.plans)));
      if (Number.isFinite(calibration.nominalCoverage)) {
        facts.append(fact('Целевое покрытие', format(100 * calibration.nominalCoverage) + ' %'));
      }
      section.append(facts);
    } else {
      const text = evaluation?.metrics?.RIDGE?.count === 0
        ? 'Не рассчитан. Для калибровки нужны сравнения прогнозов Ridge с фактом.'
        : calibration?.reason === 'INSUFFICIENT_CALIBRATION_GROUPS'
          ? 'Не рассчитан. Для калибровки мало проверенных этапов или планов.'
          : 'Недоступен.';
      section.append(element('p', text));
    }
    report.append(section);
  }

  function renderIssuedPerformance(report, performance) {
    if (!performance) {
      report.append(element('p', 'Статистика выданных прогнозов недоступна.'));
      return;
    }
    if (performance.releasedAt === null) {
      report.append(element('p', 'У этой ревизии ещё не было активации.'));
      return;
    }
    const release = element('p', null, 'model-performance-period');
    release.append('Планы, созданные после ', date(performance.releasedAt), '.');
    report.append(release);
    if (!performance.plansWithForecasts) {
      report.append(element('p', 'Для этих планов пока нет зафиксированных прогнозов.', 'model-explanation'));
      return;
    }
    report.append(element('p', 'Планов с прогнозами ' + format(performance.plansWithForecasts)));
    const results = element('div', null, 'model-issued-results');
    for (const [label, metrics] of [['По этапам', performance.step], ['По планам целиком', performance.plan]]) {
      const sample = element('div', null, 'model-score');
      sample.append(element('h4', label));
      const facts = element('dl', null, 'model-report-facts');
      facts.append(fact('Сверено с фактом', format(metrics.comparedCount) + ' из ' + format(metrics.issuedCount)));
      if (Number.isFinite(metrics.maeMs)) {
        facts.append(fact('Средняя абсолютная ошибка', format(metrics.maeMs / millisecondsPerMinute) + ' мин'));
      }
      if (Number.isFinite(metrics.wapePercent)) facts.append(fact('WAPE', format(metrics.wapePercent) + ' %'));
      sample.append(facts);
      if (!metrics.issuedCount) sample.append(element('p', 'Нет точечных прогнозов.', 'muted'));
      else if (!metrics.comparedCount) sample.append(element('p', 'Пока нет полного замера завершённой работы.', 'muted'));
      results.append(sample);
    }
    report.append(results);
  }

  function renderQuality() {
    const { evaluation, issuedPerformance, revision, pointEngine, modelRevisionId } = detail;
    const report = get('report');
    const historical = modelRevisionId !== overview.activeModelRevisionId;
    const training = element('details', null, 'model-training-report');
    training.open = report.querySelector('.model-training-report')?.open ?? false;
    training.append(element('summary', 'Учебная проверка'));
    get('quality-heading').textContent = historical ? 'Точность ревизии ' + revision : 'Точность на новых планах';
    get('current-report').hidden = !historical || !overview.activeModelRevisionId;
    report.replaceChildren();
    renderMethods(evaluation, pointEngine);
    renderIssuedPerformance(report, issuedPerformance);
    renderEvaluation(training, evaluation);
    renderCalibration(training, evaluation);
    report.append(training);
  }

  function renderHistory() {
    const list = get('history-list');
    list.replaceChildren();
    if (!models.length) {
      list.append(element('p', 'Ревизий пока нет.'));
      return;
    }
    const entries = element('ul', null, 'model-revision-list');
    for (const model of models) {
      const row = element('li', null);
      const choose = button('Ревизия ' + model.revision, () => void select(model.modelRevisionId, true));
      if (model.modelRevisionId === selectedId) choose.setAttribute('aria-current', 'true');
      row.append(choose, date(model.created_at),
        element('span', 'Этапов ' + format(model.stepCount) + ' · планов ' + format(model.planCount)));
      if (model.modelRevisionId === overview.activeModelRevisionId) {
        row.append(element('span', 'Назначена', 'model-status'));
      }
      entries.append(row);
    }
    list.append(entries);
  }

  async function select(id, focus = false) {
    detailRequest?.abort();
    selectedId = id;
    detail = null;
    renderHistory();
    const quality = get('quality');
    quality.hidden = !id;
    if (!id) return;
    const controller = new AbortController();
    detailRequest = controller;
    const heading = get('quality-heading');
    const report = get('report');
    heading.textContent = 'Точность на новых планах';
    get('methods').hidden = true;
    get('current-report').hidden = true;
    if (focus) heading.focus();
    report.replaceChildren(element('p', 'Загружаем результаты проверки…'));
    try {
      const response = await read({ view: 'detail', modelRevisionId: id }, controller.signal);
      if (controller.signal.aborted) return;
      detail = response;
      renderQuality();
    } catch {
      if (!controller.signal.aborted) notice(report, 'Не удалось загрузить результаты проверки.', () => void select(id, true));
    }
  }

  async function loadPage(append = false, focus = false) {
    if (!viewing || pageRequest) return;
    const controller = new AbortController();
    pageRequest = controller;
    const more = get('more-revisions');
    const status = get('live');
    const message = get(append ? 'history-notice' : 'notice');
    message.hidden = true;
    more.disabled = true;
    panel.setAttribute('aria-busy', 'true');
    status.textContent = 'Загружаем сведения о модели прогноза…';
    try {
      const query = { view: 'list', observationUnit: 'STEP' };
      if (append) query.cursor = nextCursor;
      const response = await read(query, controller.signal);
      if (controller.signal.aborted) return;
      const previousActive = overview?.activeModelRevisionId;
      const useActive = !selectedId || selectedId === previousActive;
      overview = response;
      stale = false;
      models = append ? [...models, ...response.models] : response.models;
      nextCursor = response.nextCursor;
      more.hidden = !nextCursor;
      get('history').hidden = false;
      renderCurrent();
      renderHistory();
      if (!append || useActive && selectedId !== overview.activeModelRevisionId) {
        void select(useActive ? overview.activeModelRevisionId : selectedId);
      }
      if (focus) {
        more.disabled = false;
        const target = append ? (nextCursor ? more : get('history').querySelector('summary')) : get('overview-heading');
        target.focus();
      }
    } catch {
      if (!controller.signal.aborted) {
        if (overview && !append) {
          stale = true;
          renderCurrent();
        }
        notice(message, overview ? 'Не удалось обновить сведения о модели.' : 'Не удалось загрузить сведения о модели.',
          () => void loadPage(append, true));
        if (focus) message.querySelector('button').focus();
      }
    } finally {
      if (pageRequest === controller) {
        pageRequest = null;
        more.disabled = false;
        panel.removeAttribute('aria-busy');
        status.textContent = '';
      }
    }
  }

  get('more-revisions').addEventListener('click', () => void loadPage(true, true));
  get('current-report').addEventListener('click', () => void select(overview.activeModelRevisionId, true));
  window.addEventListener('plan-time-tracker:view-changed', ({ detail: view }) => {
    viewing = view.view === 'settings';
    if (!viewing) {
      detailRequest?.abort();
      pageRequest?.abort();
      pageRequest = null;
      panel.removeAttribute('aria-busy');
      get('live').textContent = '';
      return;
    }
    timeZone = view.timeZone ?? document.querySelector('#tz')?.value ?? timeZone;
    void loadPage();
  });
  window.addEventListener('plan-time-zone-changed', () => {
    timeZone = document.querySelector('#tz')?.value ?? timeZone;
    if (overview) {
      renderCurrent();
      renderHistory();
    }
    if (detail) renderQuality();
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void loadPage();
  });
  window.addEventListener('pageshow', () => void loadPage());
})();
`;

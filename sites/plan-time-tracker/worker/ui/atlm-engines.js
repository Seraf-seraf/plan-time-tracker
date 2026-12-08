import { ATLM_POINT_ENGINES, METHOD_FORECAST_NOT_RECORDED } from '../atlm/model.js';

const METHOD_LABELS = { OLS: 'OLS', RIDGE: 'Ridge', BAYESIAN: 'Bayesian' };

export const atlmEnginesScript = String.raw`
  const atlmEngineLabels = ${JSON.stringify(ATLM_POINT_ENGINES.map(engine => [engine, METHOD_LABELS[engine]]))};
  function atlmEngineValue(row, engine, format, reason, showError = false) {
    const forecast = row.forecastsByEngine?.[engine];
    if (forecast?.status !== 'AVAILABLE')
      return 'Недоступно. ' + reason(forecast?.unavailableReason ?? ${JSON.stringify(METHOD_FORECAST_NOT_RECORDED)});
    const primary = row.pointEngine === engine ? ' · Основной' : '';
    const errorMs = row.signedErrorsByEngine?.[engine];
    const error = showError && Number.isFinite(errorMs) ? ' · ошибка ' + (errorMs > 0 ? '+' : '') + format(errorMs) : '';
    return format(forecast.pointMs) + primary + error;
  }

  function atlmEngineQuality(summary, make, format, percent, ratio) {
    const sections = [];
    for (const [heading, group, common] of [
      ['Качество по методам', summary.engines, false],
      ['Сравнение трёх методов на одних и тех же планах', summary.commonCohort?.engines, true],
    ]) {
      if (!group) continue;
      const section = make('section', null, 'atlm-engine-quality');
      section.append(make('h5', heading));
      if (common) section.append(make('p', 'Планов в общей выборке: ' + summary.commonCohort.caseCount));
      const grid = make('div', null, 'atlm-engine-grid');
      for (const [engine, label] of atlmEngineLabels) {
        const result = group[engine];
        if (!result) continue;
        const method = make('div', null, 'atlm-engine-method');
        const details = make('dl');
        const bias = Number.isFinite(result.signedBiasPercent)
          ? format(result.meanSignedErrorMs) + ' · ' + percent(result.signedBiasPercent)
          : format(result.meanSignedErrorMs);
        const metrics = [
          ...(!common ? [
            ['Доступность', ratio(result.forecastAvailability)],
            ['Отказы метода', result.unavailableCount],
            ['Прогноз не записан', result.notRecordedCount],
            ['Без расчёта', result.notAttemptedCount],
          ] : []),
          ['Сопоставимых планов', result.caseCount],
          ['MAE', format(result.maeMs)],
          ['Медиана абсолютной ошибки', format(result.medaeMs)],
          ['WAPE', percent(result.wapePercent)],
          ['Смещение', bias],
        ];
        for (const [name, value] of metrics) {
          const item = make('div');
          item.append(make('dt', name), make('dd', String(value)));
          details.append(item);
        }
        method.append(make('h6', label), details);
        grid.append(method);
      }
      section.append(grid);
      sections.push(section);
    }
    return sections;
  }
`;

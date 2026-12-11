## Оценить задачу до первого запуска плана

Получите схему `agent-task-v4` из `GetTrackerInfo.assessments.atlm.agentTaskSchema`. Если доступен навык assess-task, используйте его справочник и пример запроса. Перед анализом вызовите `GetTaskAssessment` с одним `planId` и сохраните `currentRequirementsDigest`. В `SaveTaskAssessment` передайте его как `expectedRequirementsDigest`, заполните `context.agentTask` и добавьте `predictionRequest:{method:"ATLM",methodVersion:1}`. Сервер сохраняет три прогноза, время расчёта и сведения о модели в `serverEstimation` ревизии оценки.

Для каждой границы пройдите по веткам плана и критериям приёмки. Каждую операцию свяжите со сценарием, который проверяет её результат. Для сохранения и отдельного чтения нужны WRITE и READ. Чтение внутри атомарной записи входит в WRITE.

Перед первым `StartPlan` вызовите `GetSavedEstimate`. Статус `assessmentReadiness.status=READY` разрешает запуск независимо от доступности прогнозного числа. При `READY` сверьте `readCount`, `writeCount` и `writeRatio` в `assessmentReadiness.operations` с операциями плана. Если пропустили поведение или учли его дважды, исправьте оценку новой ревизией. При других статусах исправьте оценку по коду и путям в `assessmentReadiness`. Первый запуск фиксирует все три результата на весь план. В ответе покажите OLS, Ridge и Bayesian из `forecastsByEngine` в этом порядке. Для каждого укажите время или «Недоступно» с причиной. Пометьте «Основной» метод из `serverEstimation.pointEngine`. Историческую медиану и интервал основного прогноза подпишите отдельно.

## Готовность этапного плана

Проверьте plan.observationUnit. Для STEP запросите GetTaskAssessment с planId и stepId для каждого этапа. Сохраните его текущий digest, полный agent-task-v4 и predictionRequest в SaveTaskAssessment. При правке посмотрите missingStepIds. Сохраните новую ревизию только для изменившихся этапов. Готовность READY допускает первый старт, в том числе когда модель ещё не выдала точку.

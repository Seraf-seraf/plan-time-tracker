## Оценить этапы до первого запуска

Прочитайте `GetTrackerInfo.assessments.atlm.agentTaskSchema` и список этапов в `GetPlanProgress`. Для каждого этапа вызовите `GetTaskAssessment` с `planId` и `stepId`. Сохраните `currentRequirementsDigest` и заполните `context.agentTask` версии `agent-task-v4` по требованиям этого этапа. Учитывайте его операции, риски и критерии приёмки.

В `SaveTaskAssessment` передайте оба идентификатора, `expectedRequirementsDigest`, признаки и `predictionRequest:{method:"ATLM",methodVersion:1}`. Первичное заполнение до запуска выполняйте с новым `assessmentId` и `expectedVersion:0`, когда `latestAssessment` отсутствует.

Существующие признаки меняйте только по прямому поручению пользователя. Это же правило действует при заполнении пропусков после старта. Для просмотра читайте `latestAssessment.payload.context.agentTask`. Для правки сохраните тот же `assessmentId`, передайте исправленный `latestAssessment.payload` с `userDirected:true`, актуальным digest и `predictionRequest`, а в `expectedVersion` укажите `latestAssessment.revision`. При конфликте перечитайте данные. Хранится только последнее состояние признаков. В `GetSavedEstimate` после правки запущенного этапа смотрите `current`. Фактическое время сохраняется.

Завершите штатную подготовку среды вне активного интервала по [границе учёта](execution.md#граница-учёта-подготовка-среды-до-запуска). Подготовку, которая сама является критерием приёмки, не исключайте из работы этапа. Перед `StartPlan` проверьте `assessmentReadiness.status=READY` в `GetSavedEstimate`. Готовность разметки допускает старт и при недоступном числовом прогнозе. Прогноз плана трекер собирает из прогнозов этапов по расписанию. Покажите OLS, Ridge и Bayesian с причинами недоступности и выделите основной метод.

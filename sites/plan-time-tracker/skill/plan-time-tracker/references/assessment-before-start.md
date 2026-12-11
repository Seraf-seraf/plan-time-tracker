## Оценить этапы до первого запуска

Прочитайте `GetTrackerInfo.assessments.atlm.agentTaskSchema` и список этапов в `GetPlanProgress`. Для каждого этапа вызовите `GetTaskAssessment` с `planId` и `stepId`. Сохраните `currentRequirementsDigest` и заполните `context.agentTask` версии `agent-task-v4` по требованиям этого этапа. Учитывайте его операции, риски и критерии приёмки.

В `SaveTaskAssessment` передайте оба идентификатора, `expectedRequirementsDigest`, признаки и `predictionRequest:{method:"ATLM",methodVersion:1}`. Для каждого этапа заведите свою серию оценок. После правок обновите разметку этапов из `missingStepIds`.

Перед `StartPlan` проверьте `assessmentReadiness.status=READY` в `GetSavedEstimate`. Готовность разметки допускает старт и при недоступном числовом прогнозе. Прогноз плана трекер собирает из прогнозов этапов по расписанию. Покажите OLS, Ridge и Bayesian с причинами недоступности и выделите основной метод.

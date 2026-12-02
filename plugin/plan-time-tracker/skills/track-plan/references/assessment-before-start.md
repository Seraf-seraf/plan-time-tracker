## Оценить задачу до первого запуска плана

Получите схему `agent-task-v4` из `GetTrackerInfo.assessments.atlm.agentTaskSchema`. Если доступен навык assess-task, используйте его справочник и пример запроса. Перед анализом вызовите `GetTaskAssessment` с одним `planId` и сохраните `currentRequirementsDigest`. В `SaveTaskAssessment` передайте его как `expectedRequirementsDigest`, заполните `context.agentTask` и добавьте `predictionRequest:{method:"ATLM",methodVersion:1}`. Сервер сохраняет прогноз в `serverEstimation`.

Для каждой границы пройдите по веткам плана и критериям приёмки. Каждую операцию свяжите со сценарием, который проверяет её результат. Для сохранения и отдельного чтения нужны WRITE и READ. Чтение внутри атомарной записи входит в WRITE.

Перед первым `StartPlan` вызовите `GetSavedEstimate`. Статус `assessmentReadiness.status=READY` разрешает запуск независимо от доступности прогнозного числа. При `READY` сверьте `readCount`, `writeCount` и `writeRatio` в `assessmentReadiness.operations` с операциями плана. Если пропустили поведение или учли его дважды, исправьте оценку новой ревизией. При других статусах исправьте оценку по коду и путям в `assessmentReadiness`. Первый запуск фиксирует результат на весь план.

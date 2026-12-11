# Реестр и публикация модели

## Инструменты MCP

| Инструмент | Назначение |
| --- | --- |
| `CreateTrainingSnapshot` | Зафиксировать неизменяемый снимок в `mode:'create'`. В `mode:'read'` использовать `view:'list'` для списка или передать `snapshotId` для остальных видов. |
| `SaveDatasetRevision` | Сохранить решение по каждой строке снимка. Для завершённого неудалённого плана учитель заполняет признаки и время. Пропуск такого плана требует явного решения пользователя. |
| `GetDatasetRevision` | Найти ревизию через `view:'list'` с необязательным `snapshotId`. Для сводки, строк и выгрузки передать `datasetRevisionId`. |
| `RegisterModelRevision` | Сохранить пакет локального обучения с артефактом, отчётом и происхождением данных через `prepare`, `putPart` и `commit` с неизменными `datasetRevisionId`, `file` и `commandId`. |
| `ListModelRevisions` | Прочитать список и указатель через `view:'list'`, одну ревизию через `view:'detail'`, историю через `view:'activations'`. Выгрузка требует `modelRevisionId`. По умолчанию `fileKind:'BUNDLE'`, для одного артефакта используйте `'ARTIFACT'`. |
| `ActivateModelRevision` | Назначить ревизию по актуальному указателю и версии активации. Для допуска `REQUIRES_EXPERIMENTAL_ACK` требуется явное согласие пользователя. |

Для сводок, активации и отката нужен подключённый MCP с правами владельца. Для выгрузки и загрузки пакета используйте [правила передачи файлов](transfer.md). Перед регистрацией проверьте, что `registry.teacherRecipeIds` поддерживает `recipeId` пакета.

## Зарегистрировать, активировать или откатить

1. Если регистрация входит в поручение и тренер вернул `0`, передайте `registration.bundle.json` в `RegisterModelRevision` с `datasetRevisionId`. `REGISTERED` сохраняет модель и отчёт. Сообщите `modelRevisionId`, число обучающих планов и результат регистрации. Указатель для новых прогнозов меняется отдельной командой.
2. При порученной активации вызовите `ListModelRevisions({schemaVersion:1,view:'list'})`. Используйте `activeModelRevisionId` (включая `null`) и `activationVersion` как `expectedActiveModelRevisionId` и `expectedActivationVersion`. В `ActivateModelRevision` укажите `modelRevisionId`, новый `commandId` и причину. Если ответ потерян, проверьте `GetCommandResult` или повторите точный запрос с тем же `commandId`. При `MODEL_ACTIVATION_CONFLICT` перечитайте указатель и проверьте, остаётся ли выбранная ревизия нужной по поручению. Для новых значений CAS используйте новый `commandId`.
3. Для v4 достаточно порученной активации с актуальными значениями CAS. `ELIGIBLE` означает допуск к активации. Точность покажут выданные прогнозы после завершения сопоставимых планов. Если реестр требует `REQUIRES_EXPERIMENTAL_ACK` или `EXPERIMENTAL_CONFIRMATION_REQUIRED`, передайте `acceptExperimental:true` после явного согласия пользователя.
4. Для отката вызовите `ActivateModelRevision` с ID прежней пригодной ревизии и актуальным CAS. Для допуска и подтверждения примените то же правило. После активации или отката сверяйте назначение `activeModelRevisionId`, доступную для прогнозов ревизию `servingModelRevisionId` и историю через `view:'activations'`. Прогноз уже начатого плана остаётся зафиксированным. Проспективная проверка новой модели появится по прогнозам, выданным этой ревизией после активации.

`MODEL_SOURCES_CHANGED` при регистрации или активации означает, что нужен пакет из свежего снимка. Если поручено полное обновление модели, повторите подготовку и обучение. Если поручено действие с конкретной ревизией, сообщите её ID и причину отказа.

## Реестр STEP

RegisterModelRevision принимает типизированный datasetRevisionId и проверяет источники каждой пары planId и stepId. ListModelRevisions с observationUnit STEP возвращает этапные модели и историю активаций. Для ActivateModelRevision передавайте действующие expectedActiveModelRevisionId и expectedActivationVersion своего режима. Откат использует предыдущий идентификатор модели и текущую версию переключения. Архивный прогноз первого старта читается через GetSavedEstimate.

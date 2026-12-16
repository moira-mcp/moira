---
title: Паттерн перепланирования
description: Пересмотр многошагового плана во время выполнения через teleport, ревью шага и проверку покрытия перед сдачей
---

Workflow, который строит многошаговый план и затем выполняет его пункты, нуждается в способе
изменить этот план уже после старта выполнения. Это случай плана в общем паттерне
[Пересмотр процесса](/ru/docs/patterns/process-revision/): те же три части — вход-прыжок, владелец
пересмотра, возврат в обычный цикл — применённые к плану. К пересмотру ведут три ситуации: агент
видит во время выполнения, что план неверен, ревью шага опровергает решение или проверка
покрытия перед сдачей находит требования, которые план вообще не закрывал.

Выбирайте возврат по причине. Архитектурное ревью может обнаружить пропущенную при импорте
проверку дубликатов. Реализуйте согласованную проверку в том же пункте без нового согласования
плана. А упавший тест может показать, что выбранный идентификатор не позволяет различить две
допустимые строки. Если нужно изменить решение, границы, зависимость или критерий, сначала
пересмотрите затронутую часть плана. Сохраните пригодные результаты. Если не хватает только
свидетельств, получите их до решения. После исправления выполните
[затронутые проверки](/ru/docs/patterns/repair-reach/), включая все обязательные повторы.

## Маршруты

```mermaid
flowchart TD
    A[build-plan] --> B[execute-step]
    B --> R[review-step]
    R -->|step ok| B
    R -->|plan must change| U[revise-plan]
    B --> F[validate-requirements-coverage]
    F -->|plan gap| U
    F -->|implementation gap| B
    F -->|covered| D[final review]
    T[teleport-replan] -.when available.-> U
    U --> V[review-plan] --> B
```

Один владелец пересмотра обслуживает все три маршрута. Вторая нода пересмотра или переменная-диспетчер,
выбирающая между несколькими такими нодами, дублируют один и тот же контракт и позволяют копиям
разойтись.

## Teleport во время выполнения

Нода `teleport` достижима вызовом `execution({ action: "step", processId, attemptId, teleportTo: "teleport-replan" })` с
идентификатором попытки из текущего предъявления. У неё нет
входящих связей — она исключена из предупреждений о недостижимых нодах и не может быть достигнута
обычной маршрутизацией. Используйте доступный переход, только когда у текущего шага нет
подходящего маршрута возврата. При активной блокировке по-прежнему нужно подтверждение.

```json
{
  "type": "teleport",
  "id": "teleport-replan",
  "hint": "Jump when new facts invalidate the plan and the step has no replan route. Keep local defects with the repair owner.",
  "directive": "You jumped here because the approved plan no longer fits the real work. State plainly what changed and what the plan must become: which units are obsolete, which must be added or reordered, and which completed outcomes stay valid.\n\nKeep every unit already executed at its position: the cursor is unchanged, so preserved positions are what let the run continue instead of repeating finished work. Their evidence entries stay as written.",
  "completionCondition": "The reason the plan no longer fits and the required plan change are stated, with executed units preserved at their positions and their recorded execution evidence left as written",
  "inputSchema": { "type": "object", "properties": {} },
  "connections": { "success": "revise-plan" }
}
```

:::caution
НЕ передавайте `input` при прыжке. Teleport покажет собственную директиву, когда переход
выполнится. Контекст запуска, включая курсор по плану, сохраняется.
:::

## Ревью шага, обнаружившее неверный план

Когда ревью шага заключает, что менять нужно план, а не только текущий шаг, оно ведёт к тому же
владельцу пересмотра, а не к повтору шага:

```json
{
  "type": "condition",
  "id": "route-plan-change",
  "cases": [
    {
      "when": {
        "operator": "eq",
        "left": { "contextPath": "review-step.step_scope" },
        "right": "plan"
      },
      "output": "plan"
    }
  ],
  "connections": {
    "plan": "revise-plan",
    "default": "execute-step"
  }
}
```

Нода `review-step` объявляет локальное поле `step_scope` с enum `step` / `plan` в inputSchema. Глобальная переменная не нужна. Фрагменты предполагают наличие названных целевых нод в содержащем workflow.

## Проверка покрытия перед сдачей

Установите причину пробела по исходному запросу и уточнениям. В этом примере `execute-step`
возобновляет работу над затронутым пунктом по замечанию. Итоговое ревью оценивает результат
целиком перед отдельно разрешённой выдачей.

```json
{
  "type": "agent-directive",
  "id": "validate-requirements-coverage",
  "directive": "Compare the current work with the original request and later decisions. Resolve missing evidence before deciding. Return plan if any agreed decision must change, repair if all gaps fit the current plan, or covered if all obligations are met. For a gap identify the item, cause and evidence for the next owner.",
  "completionCondition": "The result accounts for every current requirement and explains the cause of any gap.",
  "inputSchema": {
    "type": "object",
    "properties": {
      "outcome": { "type": "string", "enum": ["plan", "repair", "covered"] },
      "finding": { "type": "string", "minLength": 1 }
    },
    "required": ["outcome"],
    "if": { "properties": { "outcome": { "enum": ["plan", "repair"] } } },
    "then": { "required": ["finding"] }
  },
  "cases": [
    {
      "when": {
        "operator": "eq",
        "left": { "contextPath": "validate-requirements-coverage.outcome" },
        "right": "plan"
      },
      "output": "plan"
    },
    {
      "when": {
        "operator": "eq",
        "left": { "contextPath": "validate-requirements-coverage.outcome" },
        "right": "repair"
      },
      "output": "repair"
    }
  ],
  "connections": {
    "plan": "revise-plan",
    "repair": "execute-step",
    "success": "final-review"
  }
}
```

## Что владелец пересмотра обязан сохранить

Владелец публикует новый план и держит истинными две вещи, ровно как требует общий паттерн. Уже
выполненные пункты остаются на своих позициях, поэтому курсор выполнения сохраняет смысл, а сделанная
работа не повторяется; записанные доказательства остаются как есть. Длина плана выводится из только
что опубликованного плана, а не утверждается отдельно, и становится авторитетной для выполнения лишь
после того, как новый план прошёл независимое ревью — и, в режиме interactive, согласование
пользователем.

## Связанное

- [Пересмотр процесса](/ru/docs/patterns/process-revision/) — общий паттерн за этими маршрутами
- [Цикл валидации](/ru/docs/patterns/validation-loop/) — ограниченная ре-валидация вокруг одной ноды
- [Самопроверка полноты](/ru/docs/patterns/self-review/) — проверка покрытия перед сдачей
- [Эскалация](/ru/docs/patterns/escalation/) — доведение границы цикла до пользователя
- [Создание workflow](/ru/docs/guides/workflow-creation/) — правила атомарности пунктов плана

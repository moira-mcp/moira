import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Plus, X } from "lucide-react";
import { isExecutionTag, MAX_EXECUTION_TAGS, MAX_TAG_LENGTH } from "@mcp-moira/shared/tag-limits";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

interface ExecutionTagFieldProps {
  tags: string[];
  onChange: (tags: string[]) => void;
  input: string;
  onInputChange: (value: string) => void;
  label: string;
  testId: string;
  disabled?: boolean;
}

/** Enter, the add button and saving directly from the input all commit one whole tag. */
export function withExecutionTag(tags: string[], input: string): string[] | null {
  if (!input) return tags;
  if (!isExecutionTag(input)) return null;
  const tag = input.trim();
  if (tags.includes(tag)) return tags;
  return tags.length < MAX_EXECUTION_TAGS ? [...tags, tag] : null;
}

export function ExecutionTagField({
  tags,
  onChange,
  input,
  onInputChange,
  label,
  testId,
  disabled,
}: ExecutionTagFieldProps) {
  const { t } = useTranslation();
  const id = useId();
  const next = withExecutionTag(tags, input);
  const error =
    next === null
      ? isExecutionTag(input)
        ? t("pages.executionTags.limit", { max: MAX_EXECUTION_TAGS })
        : t("pages.executionTags.invalid", { max: MAX_TAG_LENGTH })
      : null;

  function addTag() {
    if (disabled || !input || !next) return;
    if (next !== tags) onChange(next);
    onInputChange("");
    document.getElementById(id)?.focus();
  }

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <Label htmlFor={id} className="text-xs text-muted-foreground">
        {label}
      </Label>
      <div className="flex gap-1">
        <Input
          id={id}
          data-testid={testId}
          value={input}
          disabled={disabled}
          placeholder={t("pages.executionTags.placeholder")}
          autoCapitalize="none"
          spellCheck={false}
          aria-invalid={!!error}
          aria-describedby={error ? `${id}-error` : undefined}
          onChange={(event) => onInputChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              addTag();
            }
          }}
        />
        <Button
          type="button"
          size="icon"
          variant="outline"
          disabled={disabled || !input || !next}
          onClick={addTag}
          data-testid={`${testId}-add`}
          aria-label={t("pages.executionTags.add")}
          data-hint={t("pages.executionTags.add")}
        >
          <Plus className="size-4" aria-hidden="true" />
        </Button>
      </div>
      {error && (
        <p role="alert" id={`${id}-error`} className="text-xs text-destructive">
          {error}
        </p>
      )}
      {tags.length > 0 && (
        <div className="flex max-h-32 flex-wrap gap-1 overflow-y-auto p-1">
          {tags.map((tag) => (
            <Button
              key={tag}
              type="button"
              variant="secondary"
              size="sm"
              className="h-auto min-h-7 max-w-full gap-1 py-1 text-left text-xs has-[>svg]:px-2"
              aria-label={t("pages.executionTags.remove", { tag })}
              data-hint={t("pages.executionTags.remove", { tag })}
              disabled={disabled}
              onClick={() => {
                onChange(tags.filter((item) => item !== tag));
                document.getElementById(id)?.focus();
              }}
            >
              <bdi className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{tag}</bdi>
              <X className="size-3" aria-hidden="true" />
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}

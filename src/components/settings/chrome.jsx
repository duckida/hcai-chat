import { Eye, EyeOff } from "lucide-react";
import { Button } from "@/components/primitives/button";
import { Input } from "@/components/primitives/input";
import { Label } from "@/components/primitives/label";
import { cn } from "@/lib/utils";

function SectionLabel({ htmlFor, id, children, description }) {
  return (
    <div className="space-y-1">
      <Label
        // `id` lets a control that `htmlFor` cannot reach — a React Aria Select,
        // whose trigger is a button — point at this visible text instead.
        id={id}
        htmlFor={htmlFor}
        className="text-[13px] font-bold text-muted-foreground uppercase tracking-widest pl-1"
      >
        {children}
      </Label>
      {description && (
        <p className="text-xs text-muted-foreground pl-1 leading-relaxed">
          {description}
        </p>
      )}
    </div>
  );
}

function SectionHeading({ title, description }) {
  return (
    <div className="space-y-1">
      <h3 className="text-xl font-[900] tracking-tight text-foreground">
        {title}
      </h3>
      {description && (
        <p className="text-sm text-muted-foreground leading-relaxed">
          {description}
        </p>
      )}
    </div>
  );
}

function SwitchRow({ id, label, description, checked, onChange }) {
  const descriptionId = `${id}-description`;
  const labelId = `${id}-label`;
  return (
    <div className="flex items-center justify-between py-3 px-4 bg-muted rounded-xl border border-border">
      <div>
        {/* `htmlFor` alone does not name this control. It points at a <button>,
            which is not a labelable element, so the association never reaches
            the accessibility tree and every switch in Settings announced as
            "switch, on" with nothing saying what it switches. React noticed:
            "If you do not provide a visible label, you must specify an
            aria-label or aria-labelledby attribute." */}
        <Label
          id={labelId}
          htmlFor={id}
          className="text-[13px] font-bold text-foreground uppercase tracking-widest"
        >
          {label}
        </Label>
        <p
          id={descriptionId}
          className="text-xs text-muted-foreground mt-0.5 pl-1"
        >
          {description}
        </p>
      </div>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-labelledby={labelId}
        aria-describedby={descriptionId}
        onClick={() => onChange(!checked)}
        className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
          checked ? "bg-primary" : "bg-muted-foreground/30"
        }`}
      >
        <span
          className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
            checked ? "translate-x-6" : "translate-x-1"
          }`}
        />
      </button>
    </div>
  );
}

/**
 * A row of exclusive choices rendered as native radios under a custom skin.
 *
 * Native radios, not a React Aria Select: a select renders its options in a
 * portal that no overlay opens inside a dialog under jsdom, so its value could
 * never be asserted in the settings tests. Radios keep every option in the
 * dialog subtree and reachable by keyboard on its own.
 */
function SegmentedChoice({
  name,
  label,
  description,
  options,
  value,
  onChange,
}) {
  const selected = options.find((option) => option.value === value);
  return (
    <div className="space-y-2">
      <SectionLabel id={`${name}-label`} description={description}>
        {label}
      </SectionLabel>
      <div
        role="radiogroup"
        aria-labelledby={`${name}-label`}
        className="flex items-center gap-1 rounded-xl border border-border bg-muted p-1"
      >
        {options.map((option) => {
          const active = value === option.value;
          return (
            <label
              key={option.value}
              className={cn(
                "flex h-9 flex-1 cursor-pointer select-none items-center justify-center rounded-lg px-2 text-[12px] font-semibold transition-all",
                active
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <input
                type="radio"
                name={name}
                value={option.value}
                checked={active}
                onChange={() => onChange?.(option.value)}
                className="sr-only"
              />
              <span>{option.label}</span>
            </label>
          );
        })}
      </div>
      {selected?.description && (
        <p className="pl-1 text-xs leading-relaxed text-muted-foreground">
          {selected.description}
        </p>
      )}
    </div>
  );
}

function KeyInput({
  id,
  type,
  value,
  onChange,
  placeholder,
  autoComplete,
  // What this field holds, for the reveal toggle's accessible name. Falls back
  // to the placeholder, which is at least specific — "Show value" would not be.
  label = placeholder,
  showValue,
  onToggleShow,
  error = false,
}) {
  return (
    <div className="relative group">
      <Input
        id={id}
        type={type}
        value={value}
        onChange={onChange}
        placeholder={placeholder}
        autoComplete={autoComplete}
        className={`h-12 border-border bg-muted rounded-xl px-5 transition-all focus:bg-background focus:ring-4 focus:ring-ring placeholder:text-muted-foreground font-medium ${error ? "border-red-400 focus:ring-destructive/10" : ""}`}
      />
      <Button
        variant="ghost"
        size="icon"
        onClick={onToggleShow}
        // The eye icon is the whole control; without this it is an unlabelled
        // button sitting on top of a password field.
        aria-label={showValue ? `Hide ${label}` : `Show ${label}`}
        className="absolute right-2 top-0 h-full px-3 text-muted-foreground hover:text-foreground hover:bg-transparent transition-colors"
      >
        {showValue ? (
          <EyeOff className="h-4 w-4" />
        ) : (
          <Eye className="h-4 w-4" />
        )}
      </Button>
    </div>
  );
}

export { KeyInput, SectionHeading, SectionLabel, SegmentedChoice, SwitchRow };

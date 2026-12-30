"use client";

import type { ReactNode } from "react";
import { tabFromKey } from "@/lib/tab-keys";

/**
 * A row of names to choose from, by hand or with the arrow keys, and what belongs to the chosen one below it. The row
 * scrolls sideways when it has to, so nothing may stick out below it, or the browser scrolls it up and down as well:
 * its line is its background, under the tabs, and not a border they reach over.
 */
export function DialogTabs<Id extends string>({ id, label, tabs, chosen, onChoose, children }: {
  id: string;
  label: string;
  tabs: { id: Id; name: string }[];
  chosen: Id;
  onChoose: (id: Id) => void;
  children: ReactNode;
}) {
  return (
    <>
      <div role="tablist" aria-label={label} className="mt-4 flex flex-wrap gap-x-1 bg-[linear-gradient(var(--border),var(--border))] bg-[length:100%_1px] bg-bottom bg-no-repeat bg-local">
        {tabs.map((item, index) => (
          <button
            key={item.id}
            role="tab"
            type="button"
            id={`${id}-tab-${item.id}`}
            aria-selected={chosen === item.id}
            aria-controls={`${id}-panel-${item.id}`}
            className={`min-h-10 border-b-2 px-2.5 text-sm focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring ${chosen === item.id ? "border-primary font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"}`}
            tabIndex={chosen === item.id ? 0 : -1}
            onClick={() => onChoose(item.id)}
            onKeyDown={event => {
              const next = tabFromKey(event, index, tabs.length);
              if (next === null) return;
              onChoose(tabs[next].id);
              document.getElementById(`${id}-tab-${tabs[next].id}`)?.focus();
            }}
          >
            {item.name}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`${id}-panel-${chosen}`} aria-labelledby={`${id}-tab-${chosen}`} className="mt-3 space-y-2">
        {children}
      </div>
    </>
  );
}

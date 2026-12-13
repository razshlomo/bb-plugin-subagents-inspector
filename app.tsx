import {
  definePluginApp,
  experimental_THREAD_INFO_SECTION_GROUPS,
} from "@get-bb/plugin-sdk/app";
import { validateSubagentTabTarget } from "./src/components/format.js";
import {
  RunningSubagentsBadge,
  useRunningSubagents,
} from "./src/components/RunningSubagentsBadge.js";
import { SubagentsContextCard } from "./src/components/SubagentsContextCard.js";
import { SubagentsInfoSection } from "./src/components/SubagentsInfoSection.js";
import { SubagentsPanelTab } from "./src/components/SubagentsPanelTab.js";
import { TaskPromptTab } from "./src/components/TaskPromptViewer.js";
import { useSubagentsList } from "./src/components/useSubagents.js";

function useSubagentsTabVisible({ threadId }: { threadId: string }): boolean {
  const { data } = useSubagentsList(threadId, true);
  return (data?.subagents.length ?? 0) > 0;
}

export default definePluginApp((app) => {
  app.slots.experimental_threadRowMetadata({
    id: "running-subagents",
    order: 30,
    useData: useRunningSubagents,
    component: RunningSubagentsBadge,
  });

  app.slots.experimental_threadInfoSection({
    id: "subagents",
    group: experimental_THREAD_INFO_SECTION_GROUPS.related,
    order: 25,
    component: SubagentsInfoSection,
  });

  app.slots.experimental_threadContextCardSection({
    id: "subagents",
    title: "Subagents",
    group: experimental_THREAD_INFO_SECTION_GROUPS.related,
    order: 25,
    component: SubagentsContextCard,
  });

  app.slots.experimental_tab({
    context: { kind: "thread" },
    availability: "fixed",
    id: "subagents",
    title: "Subagents",
    icon: "Bot",
    tooltip: "Inspect subagents, reasoning traces, and tool calls",
    layout: "flush",
    component: SubagentsPanelTab,
    useVisible: useSubagentsTabVisible,
    experimental_target: {
      validate: validateSubagentTabTarget,
    },
  });

  app.slots.experimental_tab({
    context: { kind: "thread" },
    availability: "action",
    id: "task-prompt",
    title: "Task prompt",
    icon: "FileText",
    tooltip: "View a subagent's task prompt as Markdown",
    layout: "flush",
    component: TaskPromptTab,
    useVisible: useSubagentsTabVisible,
  });
});

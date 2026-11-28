import { configureApi, type ApiClient } from "./api/client";
import { startProposalUpdates } from "./api/realtime";
import { newOrder, newService, openOrder, openService } from "./navigation";
import { ordersScreen } from "./screens/orders";
import { servicesScreen } from "./screens/services";
import { startOnboarding } from "./onboarding";
import { welcomeDialog } from "./ui/onboarding";
import { attachWorkspace } from "./ui/workspace-layout";

export function startApp(client: ApiClient, onboarding = false) {
  configureApi(client);
  if (client.openProposalSocket) startProposalUpdates(client.openProposalSocket, openOrder, client);
  const tabs = UITabs({
    orders: {
      label: "Заказы",
      icon: assetIcon("lucide:briefcase-business"),
      screen: ordersScreen(newOrder, openOrder),
    },
    services: {
      label: "Услуги",
      icon: assetIcon("lucide:layers"),
      screen: servicesScreen(newService, openService),
    },
  }).named("scope-diff");

  attachWorkspace(tabs);
  Router.init(tabs, { showDefaultBackButton: false });
  if (onboarding) tabs.widgets(welcomeDialog(startOnboarding(client, tabs, openOrder)));
}

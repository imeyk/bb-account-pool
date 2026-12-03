import { definePluginApp, experimental_lazy } from "@get-bb/plugin-sdk/app";

const AccountPoolSettings = experimental_lazy(() =>
  import("./settings-section.js").then((module) => ({
    default: module.AccountPoolSettings,
  })),
);
const ComposerChoice = experimental_lazy(() =>
  import("./settings-section.js").then((module) => ({
    default: module.ComposerChoice,
  })),
);
const ComposerAccount = experimental_lazy(() =>
  import("./settings-section.js").then((module) => ({
    default: module.ComposerAccount,
  })),
);

export default definePluginApp((app) => {
  app.composer.customize({
    id: "codex-account",
    scopes: ["thread", "new-thread"],
    actions: [{ id: "selected-account", component: ComposerAccount }],
    experimental_popups: [
      {
        id: "account-choice",
        label: "Аккаунт",
        component: ComposerChoice,
      },
    ],
    plusMenu: [
      {
        id: "choose",
        label: "Аккаунт",

        run: ({ composer }) => {
          composer.experimental_openPopup("account-choice");
        },
      },
    ],
  });
  app.slots.settingsSection({
    id: "accounts",
    component: AccountPoolSettings,
  });
});

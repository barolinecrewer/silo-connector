import { defineProvider, object, secrets, string } from "apps";

export const provider = defineProvider({
  name: "Silo API",
  hosts: ["silo.milopolis.org"],
  auth: {
    apiKey: secrets({
      label: "API key",
      fields: object({ token: string({ minLength: 1 }) }),
    }),
  },
});

export const requirements = { app: { accounts: { service: provider } } } as const;

/** The app accounts, as handlers and the app factory bind them. */
export type SiloRequirements = typeof requirements;

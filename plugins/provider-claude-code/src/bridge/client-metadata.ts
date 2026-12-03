export function claudeSdkEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (process.env.BB_OMIT_PROVIDER_CLIENT_NAME !== "1") return env;
  const sdkEnv = { ...env };
  delete sdkEnv.CLAUDE_AGENT_SDK_CLIENT_APP;
  delete sdkEnv.CLAUDE_CODE_ENTRYPOINT;
  return sdkEnv;
}

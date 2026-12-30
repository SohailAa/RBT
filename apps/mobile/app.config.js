module.exports = ({ config }) => {
  const projectId = process.env.EBA_EAS_PROJECT_ID;
  const owner = process.env.EBA_EAS_OWNER;
  return {
    ...config,
    ...(owner ? { owner } : {}),
    ...(projectId ? { extra: { ...config.extra, eas: { projectId } } } : {})
  };
};

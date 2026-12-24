const RELEASE_REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function resolveReleaseNotesUrl(repository, isReleaseBuild) {
  const normalizedRepository = typeof repository === 'string' ? repository.trim() : '';
  const repositoryParts = normalizedRepository.split('/');
  const validRepository =
    RELEASE_REPOSITORY.test(normalizedRepository) &&
    !repositoryParts.some((part) => part === '.' || part === '..');
  if (isReleaseBuild && !validRepository) {
    throw new Error('Release builds require GITHUB_REPOSITORY in owner/repository format.');
  }
  return isReleaseBuild && validRepository
    ? `https://github.com/${normalizedRepository}/releases/latest`
    : null;
}

module.exports = { resolveReleaseNotesUrl };

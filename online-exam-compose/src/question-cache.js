const QUESTION_CACHE_TTL_SECONDS = 60;
const QUESTION_CACHE_VERSION = "v1";

function questionCacheKey(examId) {
  return `exam:${examId}:questions:${QUESTION_CACHE_VERSION}`;
}

async function invalidateQuestionCache(cache, examId, logger = console) {
  if (!cache) return false;
  try {
    await cache.del(questionCacheKey(examId));
    return true;
  } catch (error) {
    logger.warn(JSON.stringify({
      event: "cache.operation_failed",
      operation: "invalidate",
      errorName: error.name,
    }));
    return false;
  }
}

module.exports = {
  QUESTION_CACHE_TTL_SECONDS,
  invalidateQuestionCache,
  questionCacheKey,
};

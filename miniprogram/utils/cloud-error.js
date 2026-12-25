// 云服务故障与业务错误分开处理，保留原始错误供开发者工具定位。
function cloudError(error, functionName) {
  if (error && error._normalizedCloudError) return error
  const raw = [error && error.errMsg, error && error.message, error && error.code, error && error.errCode]
    .filter(value => value !== undefined && value !== null).join(' ')
  let message = '云服务暂时不可用，请稍后重试；持续失败请联系管理员检查云环境'
  let category = 'CLOUD_UNAVAILABLE'
  if (/isolat|suspend|expired|overdue|arrear|欠费|到期|隔离|冻结/i.test(raw)) {
    category = 'ENV_UNAVAILABLE'
    message = '云环境已停服或到期，请联系管理员恢复云开发环境后重试'
  } else if (/INVALID_ENV|ENV_NOT_FOUND|env(?:ironment)?[ _]*(?:not[ _]*exist|not[ _]*found)|环境不存在/i.test(raw)) {
    category = 'ENV_NOT_FOUND'
    message = '云环境不存在或不可访问，请联系管理员检查环境配置和套餐状态'
  } else if (/FUNCTION_NOT_FOUND|function(?:name)?[^\n]*(?:not found|could not be found)|找不到.*FunctionName/i.test(raw)) {
    category = 'FUNCTION_NOT_FOUND'
    message = '服务尚未部署，请联系管理员部署云函数后重试'
  } else if (/Cannot find module/i.test(raw)) {
    category = 'FUNCTION_DEPENDENCY'
    message = '云函数依赖缺失，请联系管理员重新部署并安装云端依赖'
  } else if (/145 code exit unexpected|functions execute fail|FUNCTIONS_EXECUTE_FAIL/i.test(raw)) {
    category = 'FUNCTION_RUNTIME'
    message = '云函数启动或执行失败，请联系管理员检查运行环境和云端依赖'
  } else if (/timeout|timed out|超时/i.test(raw)) {
    category = 'TIMEOUT'
    message = '云服务响应超时，请稍后重试'
  } else if (/network|offline|网络|断网/i.test(raw)) {
    category = 'NETWORK'
    message = '网络连接失败，请检查网络后重试'
  }
  const normalized = new Error(message)
  normalized.category = category
  normalized.functionName = functionName
  normalized.cloudCode = error && (error.errCode === undefined ? error.code : error.errCode)
  normalized.originalError = error
  normalized._normalizedCloudError = true
  return normalized
}

function invalidResponse(functionName) {
  const error = new Error('服务返回数据异常，请联系管理员更新云函数后重试')
  error.category = 'INVALID_RESPONSE'
  error.functionName = functionName
  error._normalizedCloudError = true
  return error
}

module.exports = { cloudError, invalidResponse }

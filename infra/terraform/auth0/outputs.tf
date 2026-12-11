output "runtime_connection" {
  description = "Public app identifiers; never include provisioning client secrets."
  sensitive   = true
  value = {
    MDC_AUTH0_AUDIENCE         = auth0_resource_server.api.identifier
    MDC_AUTH0_WEB_CLIENT_ID    = auth0_client.app["web"].id
    MDC_AUTH0_NATIVE_CLIENT_ID = auth0_client.app["native"].id
  }
}


output "ipad_native_connection" {
  description = "iPad-specific public identifiers only; never enables the server feature or grants a test owner access."
  sensitive   = true
  value = local.ipad_callback == null ? null : {
    MDC_AUTH0_IOS_CLIENT_ID    = auth0_client.app["ipad"].id
    MDC_AUTH0_IOS_REDIRECT_URI = local.ipad_callback
  }
}

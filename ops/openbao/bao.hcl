# SettlX's OpenBao server (docs/runbooks/key-custody.md).
#
# Inside the container it listens on every interface; the host publishes it on 127.0.0.1:8200 only
# (setup-devnet.sh), so nothing off the host reaches it. Plain HTTP is acceptable on the devnet's loopback only.
# Production: its own server, TLS on the listener, and no plain HTTP anywhere.
ui            = false
disable_mlock = true
api_addr      = "http://127.0.0.1:8200"
cluster_addr  = "http://127.0.0.1:8201"

storage "raft" {
  path    = "/openbao/data"
  node_id = "settlx-devnet-1"
}

listener "tcp" {
  address     = "0.0.0.0:8200"
  tls_disable = true
  # A root token is made only from two unlock shares (root-token.sh), so these endpoints need no token: OpenBao turns
  # them off by default, which would leave a revoked root token unrecoverable.
  disable_unauthed_generate_root_endpoints = false
}

# Every request, with secret values HMAC'd (never in clear), in the data volume.
audit "file" "file" {
  options = {
    file_path = "/openbao/data/audit.log"
  }
}

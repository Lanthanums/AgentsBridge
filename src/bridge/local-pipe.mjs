export function pipeConnectionState(error) {
  switch (error.code) {
    case "ENOENT":
    case "ECONNREFUSED":
      return "absent";
    case "ECONNRESET":
    case "EPIPE":
      return "unknown";
    case "EBUSY":
      return "busy";
  }
}

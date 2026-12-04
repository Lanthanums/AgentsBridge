export function subscribeToCollaborationFeed(api, receive, reportError) {
  let closed = false;
  let receivedBootstrap = false;
  const unsubscribe = api.subscribe((update) => {
    if (closed) return;
    if (update.type === "bootstrap") receivedBootstrap = true;
    receive(update);
  });

  // The desktop publishes a committed view before returning it from snapshot().
  void api.snapshot()
    .then((snapshot) => {
      if (!closed && !receivedBootstrap) receive(snapshot);
    })
    .catch((error) => {
      if (!closed && !receivedBootstrap) reportError(error);
    });

  return () => {
    closed = true;
    unsubscribe();
  };
}

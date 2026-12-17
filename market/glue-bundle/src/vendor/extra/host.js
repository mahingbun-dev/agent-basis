function dshToolGateHost(ctx) {
  return {
    restrict: (filter) => ctx.tools.restrict(filter)
  };
}
export {
  dshToolGateHost
};

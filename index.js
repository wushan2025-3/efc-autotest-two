export default {
  async fetch() {
    return new Response("This is an ER request", {
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  },
};

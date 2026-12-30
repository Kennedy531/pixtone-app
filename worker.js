// Decodes in the background so the screen stays responsive.
import { Receiver } from "./codec.js";

const receiver = new Receiver({
  onStart: (size) => postMessage({ type: "start", ...size }),
  onRow: (row, pixels, progress) => postMessage({ type: "row", row, pixels, progress }),
  onPicture: (picture) => postMessage({ type: "picture", ...picture }),
});

onmessage = ({ data }) => {
  if (data.finish) receiver.finish();
  else receiver.feed(data.samples);
};

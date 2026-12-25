// The request compressor lives in the shared transport package so Pi and third-party
// hosts run one compression policy and one encoding label state.
export { createRequestCompressionFetch, getRequestCompressionEncoding } from "@xz-dev/ai-transport/request-compression";

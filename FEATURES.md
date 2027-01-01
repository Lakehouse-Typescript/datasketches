# DataSketches features

[Project overview](README.md) · [Quick start](README.md#quick-start) · [Guide](GUIDE.md)

## Estimate distributions

- Count distinct identifiers with HyperLogLog sketches.
- Estimate medians and other quantiles and compare rank error with cardinality error.

## Summarize streams

- Track frequently occurring values and test approximate membership.
- Sample a stream with a reservoir and combine samples collected with different capacities.

## Exchange summaries

- Serialize sketches for storage or transfer between processes.
- Check compatibility by sketch family when sharing data with Java, C++ and Python.

[Count distinct IDs and estimate the median](GUIDE.md#count-distinct-ids-and-estimate-the-median) · [Combine reservoirs of different sizes](GUIDE.md#combine-reservoirs-of-different-sizes) · [Compatibility guide](docs/COMPATIBILITY.md)

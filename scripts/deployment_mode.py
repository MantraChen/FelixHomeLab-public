"""Read the current release mode without starting or reconfiguring services."""


def deployment_mode(shared, service):
    marker = shared / f"{service}-deployment"
    mode = marker.read_text().strip() if marker.exists() else "native"
    if mode not in {"native", "container"}:
        raise ValueError(f"Invalid {service} deployment mode")
    return mode

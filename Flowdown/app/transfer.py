"""Compatibility import for the new CloseShare component.

The former Python TCP implementation has been replaced by the supplied
Node LocalShare server. Runtime callers use yakinpaylas_bridge directly.
"""

from yakinpaylas_bridge import Server as Server
